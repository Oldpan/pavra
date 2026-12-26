// oxlint-disable effecttsgo/node-builtin-import -- Scoped read-only retrieval across MEMORY.md, claims, notes, and optional OpenAI-compatible HTTP endpoints.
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
  filterExcludedMemoryLines,
  fingerprintMemoryContent,
  fingerprintSourceHandle,
  sha256Hex,
} from "./memoryRedaction.ts";
import {
  readAlignmentSynthesis,
  readDailyMemoryChunks,
  readStandingIdentityFile,
  STANDING_IDENTITY_FILES,
} from "./memoryStandingFiles.ts";
import {
  buildExclusionLookup,
  isClaimEffective,
  isClaimExcluded,
  memoryVersionStore,
  readExclusionEpoch,
  readMemoryPaused,
  type StoredRetrievalConfig,
} from "./memoryVersioning.ts";

export type RetrievalSourceKind =
  | "memory"
  | "claim"
  | "home_note"
  | "daily_note"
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
}

export interface RetrievalDocument {
  readonly ref: string;
  readonly sourceKind: RetrievalSourceKind;
  readonly text: string;
  readonly observedAt: string;
  readonly speaker: PavraMemoryClaimSpeaker;
  readonly salience: "high" | "medium" | "low";
  readonly claimKind?: PavraMemoryClaimKind;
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
const MAX_GET_CHARS = 4_000;
const MAX_HOME_NOTE_FILES = 48;
const MAX_HOME_NOTE_BYTES = 64 * 1024;
const MAX_EMBEDDING_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_RERANK_RESPONSE_BYTES = 512 * 1024;
const MAX_EMBEDDING_DIMENSIONS = 8_192;
const SAFE_NOTE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.(?:md|txt)$/u;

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
    const score =
      (bm25 + phraseBonus) *
      salienceBoost(doc.salience) *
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
      const scores = await fetchRerank(
        endpoint,
        "pavra memory",
        ["pavra memory retrieval test", "unrelated weather note"],
        2,
        fetchImpl,
      );
      if (scores.size === 0) {
        return {
          ok: false,
          latencyMs: Math.max(0, Math.round(performance.now() - start)),
          errorCode: "invalid_payload",
          message: "Endpoint returned no scores.",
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
 * Cross-encoders like BAAI/bge-reranker-v2-m3 return unbounded raw logits (e.g. -12 to +8),
 * whereas some hosted APIs return probabilities already in [0, 1]. If ANY score falls outside
 * [0, 1], apply logistic sigmoid `1 / (1 + exp(-x))` uniformly across the batch.
 */
export function normalizeRerankScores(
  rawScores: ReadonlyMap<number, number>,
): ReadonlyMap<number, number> {
  let hasUnboundedLogit = false;
  for (const score of rawScores.values()) {
    if (score < 0 || score > 1) {
      hasUnboundedLogit = true;
      break;
    }
  }
  if (!hasUnboundedLogit) return rawScores;
  const normalized = new Map<number, number>();
  for (const [idx, raw] of rawScores) {
    const clamped = Math.max(-40, Math.min(40, raw));
    normalized.set(idx, 1 / (1 + Math.exp(-clamped)));
  }
  return normalized;
}

function stableSavedExcerptRef(source: { readonly kind: string; readonly taskId?: string; readonly threadId?: string; readonly messageId?: string }, text: string): string {
  const sourcePart =
    source.kind === "task"
      ? `task:${source.taskId ?? ""}`
      : `msg:${source.threadId ?? ""}:${source.messageId ?? ""}`;
  return `saved_excerpt:${sha256Hex(`${sourcePart}|${fingerprintMemoryContent(text)}`).slice(0, 24)}`;
}

// Strictly server-side scoped document loader: side chats never read MEMORY.md,
// claims, notes/, standing files, main daily logs, main private notes, or other side chats.
// Exclusions and claim validUntil expiry apply uniformly.
async function loadScopedMemoryDocuments(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly threadId: ThreadId;
  readonly kinds?: readonly RetrievalSourceKind[];
  readonly nowMs?: number;
  readonly nowIso?: string;
  readonly chatHistory?: readonly ScopedChatHistorySnippet[];
}): Promise<readonly RetrievalDocument[]> {
  const { stateDir, binding, threadId } = input;
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  const isSide = isPavraSideChat(threadId) && threadId !== binding.threadId;
  const allowedKinds = input.kinds?.length ? new Set(input.kinds) : null;
  const wants = (kind: RetrievalSourceKind) => !allowedKinds || allowedKinds.has(kind);

  const docs: RetrievalDocument[] = [];
  const home = assistantHome(stateDir, "personal");
  const versionStore = memoryVersionStore(stateDir);
  const workspace = await assistantWorkspaceStore(stateDir).read(binding);
  const [privateConv, shared, exclusionsStore] = await Promise.all([
    conversationFile(stateDir, binding, threadId).read(),
    sharedFile(stateDir, binding).read(),
    versionStore.readExclusions(binding.id),
  ]);
  const exclusions = buildExclusionLookup(exclusionsStore);

  if (!isSide) {
    if (wants("memory")) {
      try {
        const mem = await home.readMemory(binding);
        const lines = mem.content.split(/\r\n?|\n/u);
        const fallbackAt = input.nowIso ?? DateTime.formatIso(DateTime.nowUnsafe());
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i]!.trim();
          if (!line) continue;
          if (exclusions.contentHashes.has(fingerprintMemoryContent(line))) continue;
          docs.push({
            ref: `memory:L${i + 1}`,
            sourceKind: "memory",
            text: line,
            observedAt: fallbackAt,
            speaker: "user",
            salience: "high",
          });
        }
      } catch {
        // Ignore unreadable memory here; caller validates separately.
      }

      // Include standing identity files & alignment synthesis when non-empty.
      for (const fileName of STANDING_IDENTITY_FILES) {
        try {
          const standing = await readStandingIdentityFile({
            stateDir,
            binding,
            fileName,
            exclusions,
          });
          if (!standing.exists || !standing.content.trim()) continue;
          docs.push({
            ref: `standing:${fileName}`,
            sourceKind: "memory",
            text: standing.content.slice(0, 4_000),
            observedAt: standing.updatedAt ?? input.nowIso ?? DateTime.formatIso(DateTime.nowUnsafe()),
            speaker: "user",
            salience: "high",
          });
        } catch {
          // Ignore unreadable standing file safely.
        }
      }
      try {
        const synthesis = await readAlignmentSynthesis({ stateDir, binding, exclusions });
        if (synthesis) {
          docs.push({
            ref: "dream:ALIGNMENT_SYNTHESIS.md",
            sourceKind: "memory",
            text: synthesis,
            observedAt: input.nowIso ?? DateTime.formatIso(DateTime.nowUnsafe()),
            speaker: "observed",
            salience: "medium",
          });
        }
      } catch {
        // Ignore missing synthesis safely.
      }
    }

    if (wants("claim")) {
      const claimsStore = await versionStore.readClaims(binding.id);
      for (const claim of claimsStore.claims) {
        if (!isClaimEffective(claim, nowMs) || isClaimExcluded(claim, exclusions)) continue;
        docs.push({
          ref: `claim:${claim.claimId}`,
          sourceKind: "claim",
          text: claim.quote ? `${claim.text} (${claim.quote})` : claim.text,
          observedAt: claim.updatedAt,
          speaker: claim.speaker,
          salience: claim.salience,
          claimKind: claim.kind,
        });
      }
    }

    if (wants("home_note")) {
      try {
        const notesDir = await ensureHomeNotesDirChain(stateDir, binding);
        const entries = await NodeFSP.readdir(notesDir, { withFileTypes: true });
        let loaded = 0;
        for (const entry of entries) {
          if (loaded >= MAX_HOME_NOTE_FILES) break;
          if (!entry.isFile() || !SAFE_NOTE_FILENAME_RE.test(entry.name)) continue;
          if (
            exclusions.sourceHandleHashes.has(fingerprintSourceHandle(`home_note:${entry.name}`))
          ) {
            continue;
          }
          const filePath = NodePath.join(notesDir, entry.name);
          try {
            const rawText = await readPrivateFile(filePath, { maxBytes: MAX_HOME_NOTE_BYTES });
            const text = filterExcludedMemoryLines(rawText, exclusions).content;
            if (!text.trim()) continue;
            const stat = await NodeFSP.lstat(filePath);
            docs.push({
              ref: `home_note:${entry.name}`,
              sourceKind: "home_note",
              text: text.slice(0, 4_000),
              observedAt: stat.mtime.toISOString(),
              speaker: "observed",
              salience: "medium",
            });
            loaded += 1;
          } catch {
            // Skip symlinks or oversized files safely.
          }
        }
      } catch (cause) {
        if (!isMissingFileError(cause)) throw cause;
      }
    }
  }

  // Daily raw memory logs (strictly scoped to main chat OR this side chat's private memory/ folder).
  if (wants("daily_note")) {
    try {
      const dailyChunks = await readDailyMemoryChunks({
        stateDir,
        binding,
        threadId,
        exclusions,
      });
      for (const chunk of dailyChunks) {
        const handle = `daily_note:${chunk.fileName}:L${chunk.lineNumber}`;
        if (exclusions.sourceHandleHashes.has(fingerprintSourceHandle(handle))) continue;
        docs.push({
          ref: `daily_note:${chunk.fileName}:L${chunk.lineNumber}`,
          sourceKind: "daily_note",
          text: chunk.text,
          observedAt: chunk.observedAt,
          speaker: chunk.text.includes("(user/") ? "user" : "observed",
          salience: "medium",
        });
      }
    } catch {
      // Ignore missing daily memory directory safely.
    }
  }

  if (wants("private_note")) {
    for (const note of privateConv.notes) {
      const noteHandle = `note:${threadId}:${note.id}`;
      if (
        exclusions.sourceHandleHashes.has(fingerprintSourceHandle(noteHandle)) ||
        exclusions.contentHashes.has(fingerprintMemoryContent(note.summary))
      ) {
        continue;
      }
      docs.push({
        ref: `private_note:${note.id}`,
        sourceKind: "private_note",
        text: note.summary,
        observedAt: note.updatedAt,
        speaker: "observed",
        salience: "medium",
      });
    }
  }

  if (wants("shared_summary")) {
    for (const row of shared.shared) {
      if (
        exclusions.sourceHandleHashes.has(fingerprintSourceHandle(`summary:${row.id}`)) ||
        exclusions.contentHashes.has(fingerprintMemoryContent(row.summary))
      ) {
        continue;
      }
      docs.push({
        ref: `shared_summary:${row.id}`,
        sourceKind: "shared_summary",
        text: row.summary,
        observedAt: row.updatedAt,
        speaker: "user",
        salience: "high",
      });
    }
  }

  if (wants("saved_excerpt")) {
    for (const item of workspace.saved) {
      if (exclusions.contentHashes.has(fingerprintMemoryContent(item.text))) continue;
      docs.push({
        ref: stableSavedExcerptRef(item.source, item.text),
        sourceKind: "saved_excerpt",
        text: item.text,
        observedAt: item.updatedAt,
        speaker: "user",
        salience: "medium",
      });
    }
  }

  if (wants("goal")) {
    for (const goal of workspace.goals) {
      const text = goal.detail ? `${goal.title}: ${goal.detail}` : goal.title;
      if (exclusions.contentHashes.has(fingerprintMemoryContent(text))) continue;
      docs.push({
        ref: `goal:${goal.id}`,
        sourceKind: "goal",
        text,
        observedAt: goal.updatedAt,
        speaker: "user",
        salience: goal.completed ? "low" : "high",
      });
    }
  }

  if (wants("result") && workspace.results) {
    for (const item of workspace.results) {
      if (item.threadId !== threadId) continue;
      const text = item.preview ? `${item.title}: ${item.preview}` : item.title;
      if (exclusions.contentHashes.has(fingerprintMemoryContent(text))) continue;
      docs.push({
        ref: `result:${item.id}`,
        sourceKind: "result",
        text,
        observedAt: item.updatedAt,
        speaker: "observed",
        salience: "medium",
      });
    }
  }

  if (wants("chat_history") && input.chatHistory && input.chatHistory.length > 0) {
    for (const snippet of input.chatHistory) {
      // Enforce strict scope: side chats may ONLY search their own thread history.
      if (isSide && snippet.threadId !== threadId) continue;
      const msgHandle = `message:${snippet.threadId}:${snippet.messageId}`;
      if (
        exclusions.sourceHandleHashes.has(fingerprintSourceHandle(msgHandle)) ||
        exclusions.contentHashes.has(fingerprintMemoryContent(snippet.text))
      ) {
        continue;
      }
      docs.push({
        ref: `chat:${snippet.threadId}:${snippet.messageId}`,
        sourceKind: "chat_history",
        text: snippet.text.slice(0, 1_500),
        observedAt: snippet.observedAt,
        speaker: snippet.role === "user" ? "user" : "observed",
        salience: "low",
      });
    }
  }

  return docs;
}

/**
 * Ensures every document in `docs` has a unit-normalized vector in the persistent sidecar
 * index for the active embedding model. Only uncached/changed content hashes are embedded,
 * in bounded batches of 16 so CPU-only local models (e.g. Spark bge-m3) never time out.
 */
async function ensureIndexedEmbeddings(input: {
  readonly stateDir: string;
  readonly bindingId: string;
  readonly endpoint: { readonly baseUrl: string; readonly model: string; readonly apiKey?: string };
  readonly docs: readonly RetrievalDocument[];
  readonly nowIso: string;
  readonly fetchImpl: RetrievalFetch;
  readonly forceRebuild?: boolean;
}): Promise<{
  readonly vectorMap: ReadonlyMap<string, Float32Array>;
  readonly stats: PavraRetrievalIndexStats;
}> {
  const indexStore = memoryEmbeddingIndexStore(input.stateDir);
  const modelKey = buildEmbeddingModelKey(input.endpoint.baseUrl, input.endpoint.model);
  const existing = input.forceRebuild ? null : await indexStore.read(input.bindingId);
  const byHash = new Map<string, IndexedVectorEntry>();
  if (existing && existing.modelKey === modelKey) {
    for (const entry of existing.entries) {
      byHash.set(entry.contentHash, entry);
    }
  }

  const docHashes = new Map<string, string>();
  const missing: Array<{ readonly contentHash: string; readonly text: string }> = [];
  const seenMissing = new Set<string>();
  for (const doc of input.docs) {
    const hash = fingerprintMemoryContent(doc.text);
    docHashes.set(doc.ref, hash);
    if (!byHash.has(hash) && !seenMissing.has(hash)) {
      seenMissing.add(hash);
      missing.push({ contentHash: hash, text: doc.text.slice(0, MAX_HYBRID_DOC_CHARS) });
    }
  }

  let dim = existing && existing.modelKey === modelKey ? existing.embeddingDim : 0;
  let dirty = Boolean(input.forceRebuild) || !existing || existing.modelKey !== modelKey;

  for (let offset = 0; offset < missing.length; offset += EMBEDDING_BATCH_SIZE) {
    const batch = missing.slice(offset, offset + EMBEDDING_BATCH_SIZE);
    const vectors = await fetchEmbeddings(
      input.endpoint,
      batch.map((item) => item.text),
      input.fetchImpl,
      RETRIEVAL_INDEX_BATCH_TIMEOUT_MS,
    );
    for (let i = 0; i < batch.length; i += 1) {
      const vec = vectors[i]!;
      dim = vec.length;
      byHash.set(batch[i]!.contentHash, {
        contentHash: batch[i]!.contentHash,
        dim: vec.length,
        vectorB64: encodeFloat32Vector(vec),
        updatedAt: input.nowIso,
      });
    }
    dirty = true;
  }

  // Prune stale hashes on full rebuild so forgotten/deleted entries leave zero residue.
  const entriesToSave = input.forceRebuild
    ? Array.from(new Set(docHashes.values()))
        .map((h) => byHash.get(h))
        .filter((e): e is IndexedVectorEntry => e !== undefined)
    : Array.from(byHash.values());

  if (dirty) {
    const nextIndex: StoredEmbeddingIndex = {
      version: 1,
      bindingId: input.bindingId,
      modelKey,
      embeddingModel: input.endpoint.model.trim() || "default",
      embeddingDim: dim,
      lastReindexedAt: input.nowIso,
      totalEntries: input.docs.length,
      entries: entriesToSave,
    };
    await indexStore.write(nextIndex).catch(() => {});
  }

  const vectorMap = new Map<string, Float32Array>();
  for (const doc of input.docs) {
    const hash = docHashes.get(doc.ref)!;
    const cached = byHash.get(hash);
    if (!cached) continue;
    const decoded = decodeFloat32Vector(cached.vectorB64, cached.dim);
    if (decoded) vectorMap.set(doc.ref, decoded);
  }

  return {
    vectorMap,
    stats: {
      indexedEntries: vectorMap.size,
      totalEntries: input.docs.length,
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
  readonly nowIso?: string;
  readonly fetchImpl?: RetrievalFetch;
  readonly chatHistory?: readonly ScopedChatHistorySnippet[];
}): Promise<PavraRetrievalIndexStats> {
  const now = DateTime.nowUnsafe();
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(now);
  const nowIso = input.nowIso ?? DateTime.formatIso(now);
  const store = memoryVersionStore(input.stateDir);
  const indexStore = memoryEmbeddingIndexStore(input.stateDir);
  const docs = await loadScopedMemoryDocuments({
    stateDir: input.stateDir,
    binding: input.binding,
    threadId: input.threadId,
    nowMs,
    nowIso,
    ...(input.chatHistory ? { chatHistory: input.chatHistory } : {}),
  });

  const { config: retrievalConfig } = await store.readRetrievalConfigSafe(input.binding.id);
  const useEmbedding =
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

  const { stats } = await ensureIndexedEmbeddings({
    stateDir: input.stateDir,
    bindingId: input.binding.id,
    endpoint: {
      baseUrl: retrievalConfig.embedding.baseUrl,
      model: retrievalConfig.embedding.model,
      ...(bound.apiKey ? { apiKey: bound.apiKey } : {}),
    },
    docs,
    nowIso,
    fetchImpl: input.fetchImpl ?? globalThis.fetch,
    forceRebuild: true,
  });
  return stats;
}

export async function searchScopedMemory(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly threadId: ThreadId;
  readonly query: string;
  readonly limit?: number;
  readonly kinds?: readonly RetrievalSourceKind[];
  readonly nowMs?: number;
  readonly nowIso?: string;
  readonly fetchImpl?: RetrievalFetch;
  readonly chatHistory?: readonly ScopedChatHistorySnippet[];
}): Promise<
  RetrievalSearchResponse & { readonly lastError?: string; readonly lastErrorCode?: string }
> {
  const now = DateTime.nowUnsafe();
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(now);
  const nowIso = input.nowIso ?? DateTime.formatIso(now);
  const limit = Math.max(1, Math.min(10, input.limit ?? 6));
  const store = memoryVersionStore(input.stateDir);
  if (await readMemoryPaused(input.stateDir, input.binding.id)) {
    return { paused: true, retrievalMode: "lexical", degradedToLexical: false, results: [] };
  }

  const startExclusionEpoch = await readExclusionEpoch(input.stateDir, input.binding.id);
  const docs = await loadScopedMemoryDocuments({
    stateDir: input.stateDir,
    binding: input.binding,
    threadId: input.threadId,
    nowMs,
    nowIso,
    ...(input.kinds ? { kinds: input.kinds } : {}),
    ...(input.chatHistory ? { chatHistory: input.chatHistory } : {}),
  });
  const lexical = scoreLexicalDocuments(input.query, docs, nowMs);
  const { config: retrievalConfig, corrupted: configCorrupted } =
    await store.readRetrievalConfigSafe(input.binding.id);
  const configRevision = retrievalConfig.configRevision ?? 0;
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;

  const useEmbedding =
    !configCorrupted &&
    retrievalConfig.embedding.enabled &&
    validateRetrievalBaseUrl(retrievalConfig.embedding.baseUrl) !== null;
  const useRerank =
    !configCorrupted &&
    retrievalConfig.rerank.enabled &&
    validateRetrievalBaseUrl(retrievalConfig.rerank.baseUrl) !== null;

  if (!useEmbedding && !useRerank) {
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
      results: lexical.slice(0, limit).map(({ doc, score }) => ({
        ref: doc.ref,
        sourceKind: doc.sourceKind,
        score: Number(score.toFixed(4)),
        observedAt: doc.observedAt,
        speaker: doc.speaker,
        excerpt: buildExcerpt(doc.text, input.query),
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

  // Full-corpus persistent dense retrieval: embed only missing chunks once, then embed query
  // (1 string) and score 100% of authorized scoped documents via cosine similarity.
  const denseScores = new Map<string, number>();
  if (useEmbedding && docs.length > 0) {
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
      const [{ vectorMap }, queryVectors] = await Promise.all([
        ensureIndexedEmbeddings({
          stateDir: input.stateDir,
          bindingId: input.binding.id,
          endpoint,
          docs,
          nowIso,
          fetchImpl,
        }),
        fetchEmbeddings(endpoint, [input.query.trim().slice(0, MAX_HYBRID_DOC_CHARS)], fetchImpl),
      ]);
      const queryUnit = normalizeQueryVector(queryVectors[0]!);
      for (const doc of docs) {
        const docVec = vectorMap.get(doc.ref);
        if (!docVec) continue;
        denseScores.set(doc.ref, dotCosineNormalized(queryUnit, docVec));
      }
      hybridSucceeded = true;
      embeddingStatus = "ok";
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
  for (const hit of lexical.slice(0, MAX_HYBRID_CANDIDATES)) {
    candidateMap.set(hit.doc.ref, {
      doc: hit.doc,
      lexicalScore: hit.score,
      denseScore: denseScores.get(hit.doc.ref) ?? 0,
    });
  }
  if (denseScores.size > 0) {
    const topDense = [...docs]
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
    const recentDocs = [...docs].sort(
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
    return { paused: false, retrievalMode: "hybrid", degradedToLexical, results: [] };
  }

  const maxLexical = Math.max(
    1e-6,
    ...Array.from(candidateMap.values()).map((c) => c.lexicalScore),
  );
  // Pre-rank the fused union and cap rerank batch at MAX_FUSED_RERANK_CANDIDATES (24).
  const preRanked = Array.from(candidateMap.values())
    .map((entry) => {
      const normLex = entry.lexicalScore / maxLexical;
      const preScore =
        denseScores.size > 0 ? 0.65 * entry.denseScore + 0.35 * normLex : normLex;
      return { ...entry, preScore };
    })
    .sort((a, b) => b.preScore - a.preScore)
    .slice(0, MAX_FUSED_RERANK_CANDIDATES);

  const scores = preRanked.map((c) => c.preScore);

  if (useRerank) {
    const bound = resolveOriginBoundApiKey({
      nextBaseUrl: retrievalConfig.rerank.baseUrl,
      savedBaseUrl: retrievalConfig.rerank.baseUrl,
      savedApiKey: retrievalConfig.rerank.apiKey,
      savedApiKeyOrigin: retrievalConfig.rerank.apiKeyOrigin,
    });
    try {
      // Request scores for ALL candidates (never limit top_n < candidates.length so un-reranked
      // items can never outrank negatively-scored items on a mismatched scale!).
      const rawReranked = await fetchRerank(
        {
          baseUrl: retrievalConfig.rerank.baseUrl,
          model: retrievalConfig.rerank.model,
          ...(bound.apiKey ? { apiKey: bound.apiKey } : {}),
        },
        input.query.trim().slice(0, MAX_HYBRID_DOC_CHARS),
        preRanked.map((c) => c.doc.text.slice(0, MAX_HYBRID_DOC_CHARS)),
        preRanked.length,
        fetchImpl,
      );
      if (rawReranked.size > 0) {
        const normalizedRerank = normalizeRerankScores(rawReranked);
        for (let i = 0; i < preRanked.length; i += 1) {
          const rScore = normalizedRerank.get(i);
          scores[i] =
            rScore !== undefined ? 0.7 * rScore + 0.3 * preRanked[i]!.preScore : 0.3 * preRanked[i]!.preScore;
        }
        hybridSucceeded = true;
        rerankStatus = "ok";
      } else {
        degradedToLexical = true;
        rerankStatus = "degraded";
        lastErrorCode = "invalid_payload";
        lastError = "Rerank endpoint returned no scores.";
      }
    } catch (cause) {
      const sanitized = sanitizeRetrievalError(cause);
      degradedToLexical = true;
      rerankStatus = "degraded";
      lastErrorCode = sanitized.code;
      lastError = sanitized.message;
    }
  }

  // Re-check BOTH memoryPaused AND exclusionEpoch after network I/O so an in-flight search
  // can NEVER leak lines or claims that were forgotten while HTTP calls were running!
  if (await readMemoryPaused(input.stateDir, input.binding.id)) {
    return { paused: true, retrievalMode: "lexical", degradedToLexical: false, results: [] };
  }
  const endExclusionEpoch = await readExclusionEpoch(input.stateDir, input.binding.id);
  const liveExclusions =
    endExclusionEpoch !== startExclusionEpoch
      ? buildExclusionLookup(await store.readExclusions(input.binding.id))
      : null;

  // Persist mutable health ONLY to retrieval-health.json fenced by configRevision.
  await store.writeRetrievalHealth({
    version: 1,
    bindingId: input.binding.id,
    configRevision,
    degradedToLexical,
    embeddingStatus,
    rerankStatus,
    ...(degradedToLexical && lastErrorCode ? { lastErrorCode } : {}),
    ...(degradedToLexical && lastError ? { lastError } : {}),
    updatedAt: nowIso,
  });

  const mode: "lexical" | "hybrid" = hybridSucceeded ? "hybrid" : "lexical";
  const ranked = preRanked
    .map((entry, idx) => ({
      doc: entry.doc,
      score: scores[idx]!,
      lexicalScore: entry.lexicalScore,
    }))
    .filter((entry) => {
      if (liveExclusions) {
        if (liveExclusions.contentHashes.has(fingerprintMemoryContent(entry.doc.text))) {
          return false;
        }
        if (liveExclusions.sourceHandleHashes.has(fingerprintSourceHandle(entry.doc.ref))) {
          return false;
        }
      }
      return mode === "lexical" ? entry.lexicalScore > 0 : entry.score > 0.05;
    })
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
      excerpt: buildExcerpt(doc.text, input.query),
      retrievalMode: mode,
    })),
  };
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
  readonly ref: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly nowMs?: number;
  readonly chatHistory?: readonly ScopedChatHistorySnippet[];
}): Promise<RetrievalGetResponse> {
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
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

  const exclusions = buildExclusionLookup(await store.readExclusions(input.binding.id));
  const isSide = isPavraSideChat(input.threadId) && input.threadId !== input.binding.threadId;
  const ref = input.ref.trim();

  if (ref === "memory" || ref.startsWith("memory:L")) {
    if (isSide) {
      return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
    }
    const home = assistantHome(input.stateDir, "personal");
    const { content: rawContent } = await home.readMemory(input.binding);
    // Preserve exact 1-based line numbers when masking excluded lines so `memory:L2` returned
    // by search ALWAYS maps to original line 2 instead of shifting off by 1!
    const rawLines = rawContent.split(/\r\n?|\n/u);
    const lineMatch = /^memory:L(\d+)$/u.exec(ref);
    if (lineMatch) {
      const targetIdx = Number(lineMatch[1]) - 1;
      const targetLine = rawLines[targetIdx];
      if (
        targetLine === undefined ||
        (targetLine.trim().length > 0 &&
          exclusions.contentHashes.has(fingerprintMemoryContent(targetLine)))
      ) {
        return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
      }
    }
    const maskedContent = rawLines
      .map((line) =>
        line.trim().length > 0 && exclusions.contentHashes.has(fingerprintMemoryContent(line))
          ? ""
          : line,
      )
      .join("\n");
    const defaultStart = lineMatch ? Number(lineMatch[1]) : input.startLine;
    const defaultEnd = lineMatch ? Math.min(defaultStart! + 15, rawLines.length) : input.endLine;
    const bounded = sliceLinesBounded(
      maskedContent,
      input.startLine ?? defaultStart,
      input.endLine ?? defaultEnd,
    );
    return { paused: false, found: true, ref, sourceKind: "memory", ...bounded };
  }

  if (ref.startsWith("claim:")) {
    if (isSide) {
      return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
    }
    const claimId = ref.slice("claim:".length);
    const claims = await store.readClaims(input.binding.id);
    const claim = claims.claims.find(
      (c) => c.claimId === claimId && isClaimEffective(c, nowMs) && !isClaimExcluded(c, exclusions),
    );
    if (!claim) {
      return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
    }
    const text = JSON.stringify({
      claimId: claim.claimId,
      kind: claim.kind,
      salience: claim.salience,
      confidence: claim.confidence,
      speaker: claim.speaker,
      text: claim.text,
      quote: claim.quote,
      ...(claim.sourcePath ? { sourcePath: claim.sourcePath } : {}),
      ...(claim.sourceLine ? { sourceLine: claim.sourceLine } : {}),
      ...(claim.validUntil ? { validUntil: claim.validUntil } : {}),
      ...(claim.supersedesClaimId ? { supersedesClaimId: claim.supersedesClaimId } : {}),
      observedAt: claim.updatedAt,
      evidenceHandles: claim.evidenceHandles,
    });
    return {
      paused: false,
      found: true,
      ref,
      sourceKind: "claim",
      ...sliceLinesBounded(text, input.startLine, input.endLine),
    };
  }

  // Legacy numeric `saved_excerpt:<idx>` compatibility fallback
  const legacySavedMatch = /^saved_excerpt:(\d+)$/u.exec(ref);
  if (legacySavedMatch) {
    const workspace = await assistantWorkspaceStore(input.stateDir).read(input.binding);
    const item = workspace.saved[Number(legacySavedMatch[1])];
    if (!item || exclusions.contentHashes.has(fingerprintMemoryContent(item.text))) {
      return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
    }
    return {
      paused: false,
      found: true,
      ref,
      sourceKind: "saved_excerpt",
      ...sliceLinesBounded(item.text, input.startLine, input.endLine),
    };
  }

  if (ref.startsWith("home_note:")) {
    if (isSide) {
      return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
    }
    const fileName = ref.slice("home_note:".length);
    if (
      !SAFE_NOTE_FILENAME_RE.test(fileName) ||
      exclusions.sourceHandleHashes.has(fingerprintSourceHandle(`home_note:${fileName}`))
    ) {
      return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
    }
    try {
      const notesDir = await ensureHomeNotesDirChain(input.stateDir, input.binding);
      const filePath = NodePath.join(notesDir, fileName);
      const rawContent = await readPrivateFile(filePath, { maxBytes: MAX_HOME_NOTE_BYTES });
      const content = filterExcludedMemoryLines(rawContent, exclusions).content;
      if (!content.trim()) {
        return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
      }
      return {
        paused: false,
        found: true,
        ref,
        sourceKind: "home_note",
        ...sliceLinesBounded(content, input.startLine, input.endLine),
      };
    } catch {
      return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
    }
  }

  const docs = await loadScopedMemoryDocuments({
    stateDir: input.stateDir,
    binding: input.binding,
    threadId: input.threadId,
    nowMs,
    ...(input.chatHistory ? { chatHistory: input.chatHistory } : {}),
  });
  const doc = docs.find((entry) => entry.ref === ref);
  if (!doc) {
    return { paused: false, found: false, ref, content: "", truncated: false, totalLines: 0 };
  }
  return {
    paused: false,
    found: true,
    ref,
    sourceKind: doc.sourceKind,
    ...sliceLinesBounded(doc.text, input.startLine, input.endLine),
  };
}

export async function explainScopedClaims(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly threadId: ThreadId;
  readonly claimId?: string;
  readonly query?: string;
  readonly nowMs?: number;
}): Promise<{
  readonly paused: boolean;
  readonly claims: readonly {
    readonly claim: PavraMemoryClaim;
    readonly effectiveStatus: PavraMemoryClaim["status"];
    readonly hasConflict: boolean;
    readonly predecessorChain: readonly PavraMemoryClaim[];
    readonly supersededByClaimIds: readonly string[];
  }[];
}> {
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  const store = memoryVersionStore(input.stateDir);
  if (await readMemoryPaused(input.stateDir, input.binding.id)) {
    return { paused: true, claims: [] };
  }
  const isSide = isPavraSideChat(input.threadId) && input.threadId !== input.binding.threadId;
  if (isSide) {
    return { paused: false, claims: [] };
  }
  const [manifest, claimsStore, exclusionsStore] = await Promise.all([
    store.readManifestRaw(input.binding.id),
    store.readClaims(input.binding.id),
    store.readExclusions(input.binding.id),
  ]);
  const exclusions = buildExclusionLookup(exclusionsStore);
  const conflicts = manifest?.pendingConflicts ?? [];

  const visibleClaims = claimsStore.claims.filter(
    (c) => c.status !== "forgotten" && !isClaimExcluded(c, exclusions),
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
      nowMs,
    );
    matched = scored
      .slice(0, 6)
      .map((hit) => claimById.get(hit.doc.ref))
      .filter((c): c is PavraMemoryClaim => c !== undefined);
  } else {
    matched = matched.slice(0, 6);
  }

  return {
    paused: false,
    claims: matched.map((claim) => {
      const predecessorChain: PavraMemoryClaim[] = [];
      const visited = new Set<string>([claim.claimId]);
      let cursorId = claim.supersedesClaimId;
      while (cursorId && !visited.has(cursorId) && predecessorChain.length < 8) {
        visited.add(cursorId);
        const prev = claimById.get(cursorId);
        if (!prev) break;
        predecessorChain.push(prev);
        cursorId = prev.supersedesClaimId;
      }
      const supersededByClaimIds = visibleClaims
        .filter((other) => other.supersedesClaimId === claim.claimId)
        .map((other) => other.claimId);
      const effectiveStatus: PavraMemoryClaim["status"] =
        claim.status === "active" && !isClaimEffective(claim, nowMs) ? "expired" : claim.status;
      return {
        claim,
        effectiveStatus,
        hasConflict: conflicts.some((conflict) => conflict.existingClaimId === claim.claimId),
        predecessorChain,
        supersededByClaimIds,
      };
    }),
  };
}
