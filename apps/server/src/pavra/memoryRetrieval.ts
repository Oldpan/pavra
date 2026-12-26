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
  filterExcludedMemoryLines,
  fingerprintMemoryContent,
  fingerprintSourceHandle,
} from "./memoryRedaction.ts";
import {
  buildExclusionLookup,
  isClaimExcluded,
  memoryVersionStore,
  readMemoryPaused,
  type StoredRetrievalConfig,
} from "./memoryVersioning.ts";

export type RetrievalSourceKind =
  | "memory"
  | "claim"
  | "home_note"
  | "private_note"
  | "shared_summary"
  | "saved_excerpt"
  | "goal"
  | "result";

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

const RETRIEVAL_HTTP_TIMEOUT_MS = 5_000;
const MAX_HYBRID_CANDIDATES = 24;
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

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? Math.max(0, dot / denom) : 0;
}

export type RetrievalFetch = typeof globalThis.fetch;

async function fetchEmbeddings(
  endpoint: { readonly baseUrl: string; readonly model: string; readonly apiKey?: string },
  inputs: readonly string[],
  fetchImpl: RetrievalFetch,
): Promise<number[][]> {
  const url = endpointUrl(endpoint.baseUrl, "/embeddings");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (endpoint.apiKey?.trim()) headers.Authorization = `Bearer ${endpoint.apiKey.trim()}`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers,
    redirect: "error",
    body: JSON.stringify({ model: endpoint.model.trim() || "default", input: inputs }),
    signal: AbortSignal.timeout(RETRIEVAL_HTTP_TIMEOUT_MS),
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

// Strictly server-side scoped document loader: side chats never read MEMORY.md,
// claims, notes/, main chat private notes, or other side chats. Exclusions apply uniformly.
async function loadScopedMemoryDocuments(input: {
  readonly stateDir: string;
  readonly binding: Binding;
  readonly threadId: ThreadId;
  readonly kinds?: readonly RetrievalSourceKind[];
  readonly nowIso?: string;
}): Promise<readonly RetrievalDocument[]> {
  const { stateDir, binding, threadId } = input;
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
    }

    if (wants("claim")) {
      const claimsStore = await versionStore.readClaims(binding.id);
      for (const claim of claimsStore.claims) {
        if (claim.status !== "active" || isClaimExcluded(claim, exclusions)) continue;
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
    for (let i = 0; i < workspace.saved.length; i += 1) {
      const item = workspace.saved[i]!;
      if (exclusions.contentHashes.has(fingerprintMemoryContent(item.text))) continue;
      docs.push({
        ref: `saved_excerpt:${i}`,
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
      docs.push({
        ref: `goal:${goal.id}`,
        sourceKind: "goal",
        text: goal.detail ? `${goal.title}: ${goal.detail}` : goal.title,
        observedAt: goal.updatedAt,
        speaker: "user",
        salience: goal.completed ? "low" : "high",
      });
    }
  }

  if (wants("result") && workspace.results) {
    for (const item of workspace.results) {
      if (item.threadId !== threadId) continue;
      docs.push({
        ref: `result:${item.id}`,
        sourceKind: "result",
        text: item.preview ? `${item.title}: ${item.preview}` : item.title,
        observedAt: item.updatedAt,
        speaker: "observed",
        salience: "medium",
      });
    }
  }

  return docs;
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

  const docs = await loadScopedMemoryDocuments({
    stateDir: input.stateDir,
    binding: input.binding,
    threadId: input.threadId,
    nowIso,
    ...(input.kinds ? { kinds: input.kinds } : {}),
  });
  const lexical = scoreLexicalDocuments(input.query, docs, nowMs);
  const retrievalConfig = await store.readRetrievalConfig(input.binding.id);
  const configRevision = retrievalConfig.configRevision ?? 0;
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;

  const useEmbedding =
    retrievalConfig.embedding.enabled &&
    validateRetrievalBaseUrl(retrievalConfig.embedding.baseUrl) !== null;
  const useRerank =
    retrievalConfig.rerank.enabled &&
    validateRetrievalBaseUrl(retrievalConfig.rerank.baseUrl) !== null;

  if (!useEmbedding && !useRerank) {
    return {
      paused: false,
      retrievalMode: "lexical",
      degradedToLexical: false,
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

  const candidateMap = new Map<string, { doc: RetrievalDocument; lexicalScore: number }>();
  for (const hit of lexical.slice(0, MAX_HYBRID_CANDIDATES)) {
    candidateMap.set(hit.doc.ref, { doc: hit.doc, lexicalScore: hit.score });
  }
  if (useEmbedding && candidateMap.size < MAX_HYBRID_CANDIDATES) {
    const recentDocs = [...docs].sort(
      (a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt),
    );
    for (const doc of recentDocs) {
      if (candidateMap.size >= MAX_HYBRID_CANDIDATES) break;
      if (!candidateMap.has(doc.ref)) {
        candidateMap.set(doc.ref, { doc, lexicalScore: 0 });
      }
    }
  }
  const candidates = Array.from(candidateMap.values());
  if (candidates.length === 0) {
    return { paused: false, retrievalMode: "hybrid", degradedToLexical: false, results: [] };
  }

  const maxLexical = Math.max(1e-6, ...candidates.map((c) => c.lexicalScore));
  const scores = candidates.map((c) => c.lexicalScore / maxLexical);
  let degradedToLexical = false;
  let lastError: string | undefined;
  let lastErrorCode: RetrievalErrorCode | undefined;
  let hybridSucceeded = false;
  let embeddingStatus: "idle" | "ok" | "degraded" = "idle";
  let rerankStatus: "idle" | "ok" | "degraded" = "idle";

  if (useEmbedding) {
    const bound = resolveOriginBoundApiKey({
      nextBaseUrl: retrievalConfig.embedding.baseUrl,
      savedBaseUrl: retrievalConfig.embedding.baseUrl,
      savedApiKey: retrievalConfig.embedding.apiKey,
      savedApiKeyOrigin: retrievalConfig.embedding.apiKeyOrigin,
    });
    try {
      const payload = [
        input.query.trim().slice(0, MAX_HYBRID_DOC_CHARS),
        ...candidates.map((c) => c.doc.text.slice(0, MAX_HYBRID_DOC_CHARS)),
      ];
      const vectors = await fetchEmbeddings(
        {
          baseUrl: retrievalConfig.embedding.baseUrl,
          model: retrievalConfig.embedding.model,
          ...(bound.apiKey ? { apiKey: bound.apiKey } : {}),
        },
        payload,
        fetchImpl,
      );
      const queryVec = vectors[0]!;
      for (let i = 0; i < candidates.length; i += 1) {
        const sim = cosineSimilarity(queryVec, vectors[i + 1]!);
        scores[i] = 0.55 * sim + 0.45 * scores[i]!;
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

  if (useRerank) {
    const bound = resolveOriginBoundApiKey({
      nextBaseUrl: retrievalConfig.rerank.baseUrl,
      savedBaseUrl: retrievalConfig.rerank.baseUrl,
      savedApiKey: retrievalConfig.rerank.apiKey,
      savedApiKeyOrigin: retrievalConfig.rerank.apiKeyOrigin,
    });
    try {
      const reranked = await fetchRerank(
        {
          baseUrl: retrievalConfig.rerank.baseUrl,
          model: retrievalConfig.rerank.model,
          ...(bound.apiKey ? { apiKey: bound.apiKey } : {}),
        },
        input.query.trim().slice(0, MAX_HYBRID_DOC_CHARS),
        candidates.map((c) => c.doc.text.slice(0, MAX_HYBRID_DOC_CHARS)),
        Math.min(limit, candidates.length),
        fetchImpl,
      );
      if (reranked.size > 0) {
        for (let i = 0; i < candidates.length; i += 1) {
          const rScore = reranked.get(i);
          if (rScore !== undefined) {
            scores[i] = 0.7 * rScore + 0.3 * scores[i]!;
          }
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

  // Re-check memoryPaused after network I/O before recording health or returning results.
  if (await readMemoryPaused(input.stateDir, input.binding.id)) {
    return { paused: true, retrievalMode: "lexical", degradedToLexical: false, results: [] };
  }

  // Persist mutable health ONLY to retrieval-health.json fenced by configRevision (NEVER writes
  // retrieval-config.json so disabled settings or cleared API keys can never be undone!).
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
  const ranked = candidates
    .map((entry, idx) => ({
      doc: entry.doc,
      score: scores[idx]!,
      lexicalScore: entry.lexicalScore,
    }))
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
}): Promise<RetrievalGetResponse> {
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
    const content = filterExcludedMemoryLines(rawContent, exclusions).content;
    const lineMatch = /^memory:L(\d+)$/u.exec(ref);
    const defaultStart = lineMatch ? Number(lineMatch[1]) : input.startLine;
    const defaultEnd = lineMatch
      ? Math.min(defaultStart! + 15, content.split(/\r\n?|\n/u).length)
      : input.endLine;
    const bounded = sliceLinesBounded(
      content,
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
      (c) => c.claimId === claimId && c.status === "active" && !isClaimExcluded(c, exclusions),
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
    readonly hasConflict: boolean;
  }[];
}> {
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

  let matched = claimsStore.claims.filter(
    (c) => c.status !== "forgotten" && !isClaimExcluded(c, exclusions),
  );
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
      input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe()),
    );
    const byId = new Map(matched.map((c) => [c.claimId, c]));
    matched = scored
      .slice(0, 6)
      .map((hit) => byId.get(hit.doc.ref))
      .filter((c): c is PavraMemoryClaim => c !== undefined);
  } else {
    matched = matched.slice(0, 6);
  }

  return {
    paused: false,
    claims: matched.map((claim) => ({
      claim,
      hasConflict: conflicts.some((conflict) => conflict.existingClaimId === claim.claimId),
    })),
  };
}
