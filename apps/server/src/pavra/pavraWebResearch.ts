import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";
import type { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { characterEntities } from "character-entities";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SaxesParser } from "saxes";
import {
  Agent as UndiciAgent,
  fetch as undiciFetch,
  type Dispatcher,
  type RequestInit as UndiciRequestInit,
  type Response as UndiciResponse,
} from "undici";
import { isSensitivePersonalClause } from "./journalDigest.ts";
import {
  redactMemorySecrets,
  textMatchesExclusionLookup,
  type ExclusionLookup,
} from "./memoryRedaction.ts";

export const WEB_RESEARCH_TIMEOUT_MS = 8_000;
export const WEB_RESEARCH_MAX_BODY_BYTES = 512 * 1024;
export const WEB_RESEARCH_MAX_REDIRECTS = 3;
export const WEB_RESEARCH_MAX_ARTICLE_CHARS = 4_000;
const WEB_RESEARCH_MAX_QUERY_CHARS = 120;
const WEB_RESEARCH_MAX_URL_CHARS = 2_048;
const WEB_RESEARCH_MAX_XML_DEPTH = 32;
const WEB_RESEARCH_MAX_XML_NODES = 10_000;

const GOOGLE_NEWS_RSS_URL = "https://news.google.com/rss/search";
const DUCKDUCKGO_HTML_URL = "https://html.duckduckgo.com/html/";

const ALLOWED_CONTENT_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "text/plain",
  "application/rss+xml",
  "application/atom+xml",
  "application/xml",
]);

const ANSI_ESCAPE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/gu;
const STRIPPED_INVISIBLE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u061C\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/gu;
const HTML_NON_CONTENT_BLOCK =
  /<(script|style|noscript|svg|iframe|canvas|template|nav|header|footer|aside|form)(?=[\s/>])[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu;
const HTML_BLOCK_BREAK =
  /<\/?(?:br|p|div|li|tr|td|th|h[1-6]|blockquote|hr|section|article|main)(?=[\s/>])[^>]*>/giu;
const HTML_TAG = /<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:[\s/][^>]*)?>/gu;
const HTML_UNCLOSED_TAG = /<[a-zA-Z][a-zA-Z0-9:-]*[\s/][^>]*$/u;
const HTML_ENTITY = /&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/gu;

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu;
const PHONE_RE =
  /(?:(?<![A-Za-z0-9])\+\d{1,3}[\s.-]?(?:\(?\d{2,4}\)?[\s.-]?){2,4}\d{2,4}(?![A-Za-z0-9])|(?<![A-Za-z0-9.])\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?![A-Za-z0-9.])|\b1[3-9]\d{9}\b)/gu;
const LOCAL_PATH_RE =
  /(?:(?:~\/|\/(?:Users|home|var|etc|tmp|opt|root|Volumes|private|mnt|srv|proc|sys|dev)\/)[^\s,;'"`<>]+|[A-Za-z]:\\[^\s,;'"`<>]+)/gu;
const REDACTED_MARKER_RE = /\[REDACTED(?:_[A-Z_]+)?\]/gu;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

export interface WebSearchResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly publisher: string;
  readonly publishedAt?: IsoDateTime;
}

export interface ReadableArticle {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  readonly publisher: string;
}

export interface WebSearchOptions {
  readonly limit?: number;
  readonly exclusions?: ExclusionLookup;
  readonly mode?: "auto" | "news" | "web";
}

export type WebResearchErrorReason =
  | "invalid-url"
  | "ssrf-blocked"
  | "dns-failed"
  | "too-many-redirects"
  | "http-status"
  | "unsupported-content-type"
  | "response-too-large"
  | "timeout"
  | "network";

const WebResearchErrorReasonSchema = Schema.Literals([
  "invalid-url",
  "ssrf-blocked",
  "dns-failed",
  "too-many-redirects",
  "http-status",
  "unsupported-content-type",
  "response-too-large",
  "timeout",
  "network",
]);

export class WebResearchError extends Schema.TaggedError<WebResearchError>()("WebResearchError", {
  reason: WebResearchErrorReasonSchema,
  status: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "invalid-url":
        return "URL must be a valid HTTPS address.";
      case "ssrf-blocked":
        return "Outbound request blocked by SSRF protection.";
      case "dns-failed":
        return "DNS resolution failed for target host.";
      case "too-many-redirects":
        return "Outbound request exceeded the redirect limit.";
      case "http-status":
        return this.status !== undefined
          ? `Remote host returned HTTP ${this.status}.`
          : "Remote host returned an unexpected HTTP status.";
      case "unsupported-content-type":
        return "Remote host returned an unsupported content type.";
      case "response-too-large":
        return "Remote response exceeded the 512 KiB size limit.";
      case "timeout":
        return "Outbound web research request timed out.";
      case "network":
        return "Outbound web research request failed.";
    }
  }
}

export const isWebResearchError = Schema.is(WebResearchError);

export type WebResearchFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface DnsAddressRecord {
  readonly address: string;
  readonly family: number;
}

export interface VerifiedPublicUrl {
  readonly url: URL;
  readonly addresses: readonly DnsAddressRecord[];
}

export type FetchReadableArticleOutcome =
  | { readonly kind: "ok"; readonly article: ReadableArticle }
  | {
      readonly kind: "blocked";
      readonly reason: "invalid-url" | "ssrf-blocked" | "dns-failed" | "too-many-redirects";
    }
  | { readonly kind: "unavailable"; readonly reason: WebResearchErrorReason | "empty" };

export type WebResearchDnsLookupFn = (hostname: string) => Promise<readonly DnsAddressRecord[]>;

export type WebResearchPinnedFetchFn = (
  input: string,
  init: UndiciRequestInit & { readonly dispatcher: Dispatcher },
) => Promise<UndiciResponse | Response>;

export const WebResearchFetch = Context.Reference<WebResearchFetchFn | undefined>(
  "t3/pavra/WebResearchFetch",
  { defaultValue: () => undefined },
);

export const WebResearchPinnedFetch = Context.Reference<WebResearchPinnedFetchFn | undefined>(
  "t3/pavra/WebResearchPinnedFetch",
  { defaultValue: () => undefined },
);

export const WebResearchDnsLookup = Context.Reference<WebResearchDnsLookupFn | undefined>(
  "t3/pavra/WebResearchDnsLookup",
  { defaultValue: () => undefined },
);

export class PavraWebResearch extends Context.Service<
  PavraWebResearch,
  {
    readonly search: (
      query: string,
      options?: WebSearchOptions,
    ) => Effect.Effect<readonly WebSearchResult[]>;
    readonly fetchReadableArticle: (url: string) => Effect.Effect<ReadableArticle | null>;
    readonly verifyPublicUrl: (url: string) => Effect.Effect<VerifiedPublicUrl, WebResearchError>;
    readonly fetchReadableArticleDetailed?: (
      url: string,
    ) => Effect.Effect<FetchReadableArticleOutcome>;
  }
>()("t3/pavra/pavraWebResearch") {}

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

export function isPublicIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return false;
  const [a, b, c] = octets;
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT / Tailscale
  if (a === 127) return false; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return true;
}

function parseIpv6Groups(raw: string): readonly number[] | null {
  const cleaned = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (!cleaned || cleaned.includes("%")) return null;
  const lowered = cleaned.toLowerCase();
  const doubleColonParts = lowered.split("::");
  if (doubleColonParts.length > 2) return null;

  const expandSegment = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Octets(tok);
        if (!v4) return null;
        out.push(((v4[0] << 8) | v4[1]) & 0xffff, ((v4[2] << 8) | v4[3]) & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/u.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = expandSegment(doubleColonParts[0]!);
    return groups && groups.length === 8 ? groups : null;
  }
  const head = expandSegment(doubleColonParts[0]!);
  const tail = expandSegment(doubleColonParts[1]!);
  if (!head || !tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...Array.from({ length: missing }, () => 0), ...tail];
}

export function isPublicIpv6(ip: string): boolean {
  const groups = parseIpv6Groups(ip);
  if (!groups) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  // Unspecified :: or loopback ::1
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    if (g6 === 0 && (g7 === 0 || g7 === 1)) return false;
    // IPv4-compatible ::/96
    return false;
  }
  // IPv4-mapped ::ffff:0:0/96 -> delegate to strict IPv4 public check
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    const embeddedV4 = `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
    return isPublicIpv4(embeddedV4);
  }
  // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
  if (g0 === 0x0064 && g1 === 0xff9b) return false;
  // Discard prefix 100::/64
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return false;
  // ULA fc00::/7
  if ((g0 & 0xfe00) === 0xfc00) return false;
  // Link-local fe80::/10 and deprecated site-local fec0::/10
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return false;
  // Multicast ff00::/8
  if ((g0 & 0xff00) === 0xff00) return false;
  // Only permit global unicast 2000::/3
  if ((g0 & 0xe000) !== 0x2000) return false;
  // Exclude special global-unicast reservations:
  // 2001:db8::/32 docs, 2001:0::/32 Teredo, 2001:2::/48 benchmarking, 2001:10::/28 & 2001:20::/28 ORCHID, 2002::/16 6to4
  if (g0 === 0x2002) return false;
  if (g0 === 0x2001) {
    if (g1 === 0x0db8 || g1 === 0x0000) return false;
    if (g1 === 0x0002 && g2 === 0x0000) return false;
    if ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020) return false;
  }
  return true;
}

export function isPublicIpAddress(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/gu, "");
  const version = NodeNet.isIP(cleaned);
  if (version === 4) return isPublicIpv4(cleaned);
  if (version === 6) return isPublicIpv6(cleaned);
  return false;
}

function isBlockedHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/\.+$/u, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".pavra.invalid") ||
    host === "metadata.google.internal"
  ) {
    return true;
  }
  return false;
}

export function parseValidatedHttpsUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > WEB_RESEARCH_MAX_URL_CHARS) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname;
  if (!host || isBlockedHostname(host)) return null;
  const unbracketed = host.replace(/^\[|\]$/gu, "");
  if (NodeNet.isIP(unbracketed) !== 0) {
    if (!isPublicIpAddress(unbracketed)) return null;
  } else {
    const normalizedHost = unbracketed.toLowerCase().replace(/\.+$/u, "");
    // Reject single-label hostnames (missing a `.` and not an IP literal, e.g. `https://intranet/`)
    // as well as malformed empty DNS labels.
    if (!normalizedHost.includes(".") || normalizedHost.split(".").some((label) => !label)) {
      return null;
    }
  }
  return parsed;
}

export function sanitizeOutboundSearchQuery(
  raw: string,
  exclusions?: ExclusionLookup,
): string | null {
  const normalizedRaw = raw
    .replace(ANSI_ESCAPE, "")
    .replace(STRIPPED_INVISIBLE, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!normalizedRaw) return null;

  // Fail closed on Forget exclusions (full hash, lines, token spans, AND CJK sliding windows)
  // BEFORE any transformation.
  if (textMatchesExclusionLookup(normalizedRaw, exclusions)) return null;

  // Reject medical / PII / third-party sensitive disclosures outright.
  if (isSensitivePersonalClause(normalizedRaw)) return null;

  // Strip secrets, emails, phone numbers, and local filesystem paths.
  const redacted = redactMemorySecrets(normalizedRaw).text;
  let cleaned = redacted
    .replace(REDACTED_MARKER_RE, " ")
    .replace(EMAIL_RE, " ")
    .replace(PHONE_RE, " ")
    .replace(LOCAL_PATH_RE, " ")
    .replace(/[`<>|{}[\]\\]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

  if (!cleaned) return null;
  if (isSensitivePersonalClause(cleaned)) return null;

  // Re-check exclusions on the cleaned query AND on individual token / CJK spans.
  if (textMatchesExclusionLookup(cleaned, exclusions)) return null;

  if (cleaned.length > WEB_RESEARCH_MAX_QUERY_CHARS) {
    cleaned = cleaned.slice(0, WEB_RESEARCH_MAX_QUERY_CHARS).trim();
  }

  // Require at least 2 meaningful letters/digits/CJK characters after scrubbing.
  const meaningful = cleaned.replace(/[^\p{L}\p{N}]+/gu, "");
  if (meaningful.length < 2) return null;
  return cleaned;
}

function decodeHtmlEntities(input: string): string {
  return input.replace(
    HTML_ENTITY,
    (match, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
      if (dec !== undefined || hex !== undefined) {
        const codePoint = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex!, 16);
        if (
          !Number.isInteger(codePoint) ||
          codePoint <= 0 ||
          codePoint > 0x10ffff ||
          (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return "";
        }
        return String.fromCodePoint(codePoint);
      }
      if (name !== undefined && Object.hasOwn(characterEntities, name)) {
        const resolved = characterEntities[name as keyof typeof characterEntities];
        if (resolved !== undefined) return resolved;
      }
      return match;
    },
  );
}

function sanitizeText(raw: string, maxChars: number): string {
  const withoutAnsi = raw.replace(ANSI_ESCAPE, "");
  const stripped = withoutAnsi
    .replace(HTML_COMMENT, "")
    .replace(HTML_NON_CONTENT_BLOCK, " ")
    .replace(HTML_BLOCK_BREAK, "\n")
    .replace(HTML_TAG, " ")
    .replace(HTML_UNCLOSED_TAG, "");
  const decoded = decodeHtmlEntities(stripped)
    .replace(ANSI_ESCAPE, "")
    .replace(HTML_TAG, " ")
    .replace(STRIPPED_INVISIBLE, "")
    .replace(/[ \t\f\v\u00A0\u3000]+/gu, " ")
    .replace(/\r\n?|\u2028|\u2029/gu, "\n")
    .replace(/[ \t]*\n[ \t]*/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  if (decoded.length <= maxChars) return decoded;
  return `${decoded.slice(0, maxChars - 1).trimEnd()}…`;
}

function sanitizeSingleLine(raw: string, maxChars: number): string {
  return sanitizeText(raw, maxChars + 64)
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, maxChars);
}

function publisherFromUrl(url: URL): string {
  return url.hostname.replace(/^www\./iu, "").slice(0, 80);
}

function canonicalUrlKey(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    for (const param of Array.from(u.searchParams.keys())) {
      if (/^(?:utm_|fbclid|gclid|oc|ref|mc_cid|mc_eid)/iu.test(param)) {
        u.searchParams.delete(param);
      }
    }
    return u.toString();
  } catch {
    return rawUrl;
  }
}

export function buildBilingualGoogleNewsUrl(query: string): {
  readonly url: URL;
  readonly acceptLanguage: string;
} {
  const isCjk = CJK_RE.test(query);
  const url = new URL(GOOGLE_NEWS_RSS_URL);
  url.searchParams.set("q", query);
  if (isCjk) {
    url.searchParams.set("hl", "zh-CN");
    url.searchParams.set("gl", "CN");
    url.searchParams.set("ceid", "CN:zh-Hans");
    return { url, acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.5" };
  }
  url.searchParams.set("hl", "en-US");
  url.searchParams.set("gl", "US");
  url.searchParams.set("ceid", "US:en");
  return { url, acceptLanguage: "en-US,en;q=0.9" };
}

function parseGoogleNewsRss(xml: string, limit: number): readonly WebSearchResult[] {
  const stack: string[] = [];
  const items: WebSearchResult[] = [];
  let nodes = 0;
  let sawChannel = false;
  const fields = new Map<string, string>();
  const parser = new SaxesParser({ xmlns: false });
  let aborted = false;

  parser.on("doctype", () => {
    aborted = true;
  });
  parser.on("opentag", ({ name }) => {
    if (aborted) return;
    if (++nodes > WEB_RESEARCH_MAX_XML_NODES || stack.length >= WEB_RESEARCH_MAX_XML_DEPTH) {
      aborted = true;
      return;
    }
    if (stack.length === 0 && name !== "rss") {
      aborted = true;
      return;
    }
    if (stack.length === 1 && name === "channel") sawChannel = true;
    if (stack.length === 2 && name === "item") fields.clear();
    stack.push(name);
  });
  const appendText = (value: string) => {
    if (aborted) return;
    if (stack.length !== 4 || stack[1] !== "channel" || stack[2] !== "item") return;
    const tag = stack[3]!;
    if (
      !["title", "source", "link", "pubDate", "dc:creator", "dc:date", "description"].includes(tag)
    )
      return;
    fields.set(tag, ((fields.get(tag) ?? "") + value).slice(0, 4096));
  };
  parser.on("text", appendText);
  parser.on("cdata", appendText);
  parser.on("closetag", () => {
    const name = stack.pop();
    if (
      aborted ||
      name !== "item" ||
      stack.length !== 2 ||
      stack[1] !== "channel" ||
      items.length >= limit
    ) {
      return;
    }
    const parsedUrl = parseValidatedHttpsUrl(fields.get("link") ?? "");
    if (!parsedUrl) return;
    const rawTitle = sanitizeSingleLine(fields.get("title") ?? "", 180);
    if (!rawTitle) return;
    const publisher =
      sanitizeSingleLine(fields.get("source") ?? fields.get("dc:creator") ?? "", 80) ||
      publisherFromUrl(parsedUrl);
    const suffix = ` - ${publisher}`;
    const title = rawTitle.endsWith(suffix) ? rawTitle.slice(0, -suffix.length).trim() : rawTitle;
    if (!title) return;
    const snippet = sanitizeSingleLine(fields.get("description") ?? "", 280);
    const rawDate = (fields.get("pubDate") ?? fields.get("dc:date") ?? "").trim();
    const parsedMs = rawDate ? Date.parse(rawDate) : Number.NaN;
    const publishedAt = Number.isFinite(parsedMs)
      ? (DateTime.formatIso(DateTime.makeUnsafe(parsedMs)) as IsoDateTime)
      : undefined;
    items.push({
      title,
      url: parsedUrl.toString(),
      snippet: snippet || title,
      publisher,
      ...(publishedAt ? { publishedAt } : {}),
    });
  });

  try {
    parser.write(xml).close();
  } catch {
    return [];
  }
  if (aborted || !sawChannel) return [];
  return items;
}

function unwrapDuckDuckGoHref(rawHref: string): URL | null {
  const decoded = decodeHtmlEntities(rawHref).trim();
  if (!decoded) return null;
  let candidate = decoded;
  if (candidate.startsWith("//")) candidate = `https:${candidate}`;
  else if (candidate.startsWith("/")) candidate = `https://duckduckgo.com${candidate}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.hostname.endsWith("duckduckgo.com") && parsed.pathname.startsWith("/l/")) {
      const uddg = parsed.searchParams.get("uddg");
      if (!uddg) return null;
      return parseValidatedHttpsUrl(uddg);
    }
    return parseValidatedHttpsUrl(parsed.toString());
  } catch {
    return null;
  }
}

export function parseDuckDuckGoHtml(html: string, limit: number): readonly WebSearchResult[] {
  const results: WebSearchResult[] = [];
  // Matches both html.duckduckgo.com (`result__a` / `result__snippet`) and lite.duckduckgo.com (`result-link` / `result-snippet`).
  const anchorRe =
    /<a\b[^>]*class="[^"]*(?:result__a|result-link)[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/giu;
  const snippetRe =
    /<(?:a|td|div|span)\b[^>]*class="[^"]*(?:result__snippet|result-snippet)[^"]*"[^>]*>([\s\S]*?)<\/(?:a|td|div|span)>/giu;

  const anchors: Array<{ readonly url: URL; readonly title: string; readonly endIdx: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(html)) !== null && anchors.length < limit * 2) {
    const href = match[1] ?? "";
    const title = sanitizeSingleLine(match[2] ?? "", 180);
    const url = unwrapDuckDuckGoHref(href);
    if (!url || !title) continue;
    anchors.push({ url, title, endIdx: match.index + match[0].length });
  }

  for (let i = 0; i < anchors.length && results.length < limit; i += 1) {
    const entry = anchors[i]!;
    const nextStart = anchors[i + 1]?.endIdx ?? html.length;
    const windowHtml = html.slice(entry.endIdx, Math.min(nextStart, entry.endIdx + 2400));
    snippetRe.lastIndex = 0;
    const snipMatch = snippetRe.exec(windowHtml);
    const snippet = snipMatch ? sanitizeSingleLine(snipMatch[1] ?? "", 280) : entry.title;
    results.push({
      title: entry.title,
      url: entry.url.toString(),
      snippet: snippet || entry.title,
      publisher: publisherFromUrl(entry.url),
    });
  }
  return results;
}

export function extractReadableArticleFromBody(input: {
  readonly url: URL;
  readonly contentType: string;
  readonly body: string;
}): ReadableArticle | null {
  const publisher = publisherFromUrl(input.url);
  if (input.contentType === "text/plain") {
    const text = sanitizeText(input.body, WEB_RESEARCH_MAX_ARTICLE_CHARS);
    if (!text) return null;
    const firstLine = text.split("\n", 1)[0]?.trim().slice(0, 160) || publisher;
    return {
      url: input.url.toString(),
      title: firstLine,
      text,
      publisher,
    };
  }

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(input.body);
  const title = titleMatch ? sanitizeSingleLine(titleMatch[1] ?? "", 180) : publisher;

  // Prefer <article> or <main> content when substantial, falling back to <body> or full HTML.
  const articleMatch = /<article\b[^>]*>([\s\S]*?)<\/article>/iu.exec(input.body);
  const mainMatch = /<main\b[^>]*>([\s\S]*?)<\/main>/iu.exec(input.body);
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/iu.exec(input.body);

  let text = "";
  if (articleMatch) {
    const candidate = sanitizeText(articleMatch[1] ?? "", WEB_RESEARCH_MAX_ARTICLE_CHARS);
    if (candidate.length >= 120) text = candidate;
  }
  if (!text && mainMatch) {
    const candidate = sanitizeText(mainMatch[1] ?? "", WEB_RESEARCH_MAX_ARTICLE_CHARS);
    if (candidate.length >= 120) text = candidate;
  }
  if (!text) {
    text = sanitizeText(bodyMatch?.[1] ?? input.body, WEB_RESEARCH_MAX_ARTICLE_CHARS);
  }
  if (!text) return null;
  return {
    url: input.url.toString(),
    title: title || publisher,
    text,
    publisher,
  };
}

function hasHttpsScheme(rawUrl: string): boolean {
  try {
    return new URL(rawUrl.trim()).protocol === "https:";
  } catch {
    return false;
  }
}

function resolveRedirectTarget(location: string, base: URL): string | null {
  try {
    return new URL(location, base).toString();
  } catch {
    return null;
  }
}

type PinnedLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address?: string | ReadonlyArray<{ readonly address: string; readonly family: number }>,
  family?: number,
) => void;

/**
 * Custom DNS lookup pinned strictly to the pre-verified public IP records returned by
 * `verifyPublicUrl`, eliminating double-DNS TOCTOU rebinding attacks.
 */
export function createPinnedDnsLookup(resolvedAddresses: readonly DnsAddressRecord[]) {
  const pinned = resolvedAddresses.map((record) => ({
    address: record.address,
    family: record.family,
  }));
  return (
    _hostname: string,
    optionsOrCallback:
      | number
      | { readonly all?: boolean | undefined; readonly family?: number | string | undefined }
      | PinnedLookupCallback
      | undefined,
    maybeCallback?: PinnedLookupCallback,
  ): void => {
    const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
    if (!callback) return;
    const lookupOptions = typeof optionsOrCallback === "function" ? undefined : optionsOrCallback;
    const wantAll =
      typeof lookupOptions === "object" && lookupOptions !== null && lookupOptions.all === true;
    const rawFamily =
      typeof lookupOptions === "number"
        ? lookupOptions
        : typeof lookupOptions === "object" && lookupOptions !== null
          ? lookupOptions.family
          : 0;
    const requestedFamily =
      rawFamily === 4 || rawFamily === "IPv4" ? 4 : rawFamily === 6 || rawFamily === "IPv6" ? 6 : 0;
    const matching =
      requestedFamily === 0 ? pinned : pinned.filter((entry) => entry.family === requestedFamily);
    if (matching.length === 0) {
      const error = Object.assign(new Error("No pinned DNS address matched requested family."), {
        code: "ENOTFOUND",
      }) as NodeJS.ErrnoException;
      callback(error);
      return;
    }
    if (wantAll) {
      callback(null, matching);
      return;
    }
    const first = matching[0]!;
    callback(null, first.address, first.family);
  };
}

function createPinnedHttpsAgent(resolvedAddresses: readonly DnsAddressRecord[]): UndiciAgent {
  const lookup = createPinnedDnsLookup(resolvedAddresses);
  return new UndiciAgent({
    connect: {
      lookup: lookup as unknown as NonNullable<
        NonNullable<ConstructorParameters<typeof UndiciAgent>[0]>["connect"]
      > extends { readonly lookup?: infer L }
        ? L
        : never,
      rejectUnauthorized: true,
    },
  });
}

// Verifies scheme, hostname, IP literal AND every DNS-resolved IPv4/IPv6 record before connecting,
// returning the verified `{ url, addresses }` records for pinned connection establishment.
export const verifyPublicUrl = Effect.fnUntraced(function* (
  rawUrl: string,
  dnsLookup: WebResearchDnsLookupFn,
): Effect.fn.Return<VerifiedPublicUrl, WebResearchError> {
  const parsed = parseValidatedHttpsUrl(rawUrl);
  if (!parsed) {
    return yield* new WebResearchError({
      reason: hasHttpsScheme(rawUrl) ? "ssrf-blocked" : "invalid-url",
    });
  }

  const host = parsed.hostname.replace(/^\[|\]$/gu, "");
  const literalFamily = NodeNet.isIP(host);
  if (literalFamily !== 0) {
    if (!isPublicIpAddress(host)) {
      return yield* new WebResearchError({ reason: "ssrf-blocked" });
    }
    return { url: parsed, addresses: [{ address: host, family: literalFamily }] };
  }

  const records = yield* Effect.tryPromise({
    try: () => dnsLookup(host),
    catch: () => new WebResearchError({ reason: "dns-failed" }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(3_000),
      orElse: () => Effect.fail(new WebResearchError({ reason: "dns-failed" })),
    }),
  );

  if (records.length === 0) {
    return yield* new WebResearchError({ reason: "dns-failed" });
  }
  const verifiedAddresses: DnsAddressRecord[] = [];
  for (const record of records) {
    const cleaned = record.address.trim().replace(/^\[|\]$/gu, "");
    const ipFamily = NodeNet.isIP(cleaned);
    if (ipFamily === 0 || !isPublicIpAddress(cleaned)) {
      return yield* new WebResearchError({ reason: "ssrf-blocked" });
    }
    verifiedAddresses.push({ address: cleaned, family: ipFamily });
  }
  return { url: parsed, addresses: verifiedAddresses };
});

type HopOutcome =
  | { readonly kind: "ok"; readonly url: URL; readonly contentType: string; readonly body: string }
  | { readonly kind: "redirect"; readonly status: number; readonly location: string };

async function consumeBoundedResponse(
  url: URL,
  response: UndiciResponse | Response,
): Promise<HopOutcome> {
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location")?.trim() ?? "";
    await response.body?.cancel().catch(() => {});
    return { kind: "redirect", status: response.status, location };
  }

  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new WebResearchError({ reason: "http-status", status: response.status });
  }

  const rawContentType = response.headers.get("content-type") ?? "";
  const mediaType = rawContentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!ALLOWED_CONTENT_TYPES.has(mediaType)) {
    await response.body?.cancel().catch(() => {});
    throw new WebResearchError({ reason: "unsupported-content-type" });
  }

  const declared = response.headers.get("content-length")?.trim();
  if (declared !== undefined && declared !== "") {
    if (!/^\d+$/u.test(declared)) {
      await response.body?.cancel().catch(() => {});
      throw new WebResearchError({ reason: "response-too-large" });
    }
    const expected = Number(declared);
    if (!Number.isSafeInteger(expected) || expected > WEB_RESEARCH_MAX_BODY_BYTES) {
      await response.body?.cancel().catch(() => {});
      throw new WebResearchError({ reason: "response-too-large" });
    }
  }

  if (!response.body) {
    return { kind: "ok", url, contentType: mediaType, body: "" };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      if (!chunk || chunk.byteLength === 0) continue;
      totalBytes += chunk.byteLength;
      if (totalBytes > WEB_RESEARCH_MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        throw new WebResearchError({ reason: "response-too-large" });
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    kind: "ok",
    url,
    contentType: mediaType,
    body: new TextDecoder("utf-8", { fatal: false }).decode(combined),
  };
}

export const safeHttpsFetch = Effect.fn("PavraWebResearch.safeHttpsFetch")(function* (
  rawUrl: string,
  headers?: Readonly<Record<string, string>>,
): Effect.fn.Return<
  { readonly url: URL; readonly contentType: string; readonly body: string },
  WebResearchError
> {
  const customFetch = yield* WebResearchFetch;
  const pinnedFetchOverride = yield* WebResearchPinnedFetch;
  const customDns = yield* WebResearchDnsLookup;
  const dnsLookup: WebResearchDnsLookupFn =
    customDns ?? ((hostname) => NodeDnsPromises.lookup(hostname, { all: true, verbatim: true }));

  const hopHeaders: Readonly<Record<string, string>> = {
    "user-agent": "PavraResearch/1.0",
    accept:
      "text/html, application/xhtml+xml, application/rss+xml, application/atom+xml, application/xml, text/plain;q=0.8",
    ...headers,
  };

  return yield* Effect.gen(function* () {
    let verified = yield* verifyPublicUrl(rawUrl, dnsLookup);

    for (let hop = 0; hop <= WEB_RESEARCH_MAX_REDIRECTS; hop += 1) {
      const hopOutcome = yield* Effect.tryPromise({
        try: async (signal) => {
          if (customFetch !== undefined) {
            const response = await customFetch(verified.url.toString(), {
              method: "GET",
              headers: hopHeaders,
              redirect: "manual",
              credentials: "omit",
              cache: "no-store",
              signal,
            });
            return await consumeBoundedResponse(verified.url, response);
          }

          // Production path: pin EVERY hop to its verified IP addresses via a per-hop UndiciAgent
          // so double-DNS TOCTOU rebinding can never connect to an internal/private address.
          const dispatcher = createPinnedHttpsAgent(verified.addresses);
          try {
            const fetchImpl: WebResearchPinnedFetchFn =
              pinnedFetchOverride ?? ((url, init) => undiciFetch(url, init));
            const response = await fetchImpl(verified.url.toString(), {
              method: "GET",
              headers: hopHeaders,
              redirect: "manual",
              credentials: "omit",
              cache: "no-store",
              signal,
              dispatcher,
            });
            return await consumeBoundedResponse(verified.url, response);
          } finally {
            await dispatcher.close().catch(() => {});
          }
        },
        catch: (cause) =>
          isWebResearchError(cause) ? cause : new WebResearchError({ reason: "network", cause }),
      });

      // Re-validate AND re-pin every redirect hop (301/302/303/307/308) BEFORE following.
      if (hopOutcome.kind === "redirect") {
        if (hop >= WEB_RESEARCH_MAX_REDIRECTS) {
          return yield* new WebResearchError({ reason: "too-many-redirects" });
        }
        if (!hopOutcome.location) {
          return yield* new WebResearchError({
            reason: "http-status",
            status: hopOutcome.status,
          });
        }
        const resolvedTarget = resolveRedirectTarget(hopOutcome.location, verified.url);
        if (!resolvedTarget) {
          return yield* new WebResearchError({ reason: "invalid-url" });
        }
        verified = yield* verifyPublicUrl(resolvedTarget, dnsLookup);
        continue;
      }

      return {
        url: hopOutcome.url,
        contentType: hopOutcome.contentType,
        body: hopOutcome.body,
      };
    }

    return yield* new WebResearchError({ reason: "too-many-redirects" });
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(WEB_RESEARCH_TIMEOUT_MS),
      orElse: () => Effect.fail(new WebResearchError({ reason: "timeout" })),
    }),
  );
});

const search = Effect.fn("PavraWebResearch.search")(function* (
  rawQuery: string,
  options?: WebSearchOptions,
): Effect.fn.Return<readonly WebSearchResult[]> {
  const cleanQuery = sanitizeOutboundSearchQuery(rawQuery, options?.exclusions);
  if (!cleanQuery) return [];
  const limit = Math.max(1, Math.min(8, Math.trunc(options?.limit ?? 5)));
  const mode = options?.mode ?? "auto";
  const isCjk = CJK_RE.test(cleanQuery);

  const runNews = Effect.gen(function* () {
    const { url, acceptLanguage } = buildBilingualGoogleNewsUrl(cleanQuery);
    const fetched = yield* safeHttpsFetch(url.toString(), {
      accept: "application/rss+xml, application/xml;q=0.9",
      "accept-language": acceptLanguage,
    }).pipe(Effect.orElseSucceed(() => null));
    if (!fetched) return [] as readonly WebSearchResult[];
    return parseGoogleNewsRss(fetched.body, limit);
  });

  const runDdg = Effect.gen(function* () {
    const ddgUrl = new URL(DUCKDUCKGO_HTML_URL);
    ddgUrl.searchParams.set("q", cleanQuery);
    if (isCjk) ddgUrl.searchParams.set("kl", "cn-zh");
    const fetched = yield* safeHttpsFetch(ddgUrl.toString(), {
      accept: "text/html, application/xhtml+xml;q=0.9",
      "accept-language": isCjk ? "zh-CN,zh;q=0.9,en;q=0.5" : "en-US,en;q=0.9",
    }).pipe(Effect.orElseSucceed(() => null));
    if (!fetched) return [] as readonly WebSearchResult[];
    return parseDuckDuckGoHtml(fetched.body, limit);
  });

  const [ddgResults, newsResults] =
    mode === "news"
      ? ([[] as readonly WebSearchResult[], yield* runNews] as const)
      : mode === "web"
        ? ([yield* runDdg, [] as readonly WebSearchResult[]] as const)
        : yield* Effect.all([runDdg, runNews], { concurrency: 2 });

  const deduped: WebSearchResult[] = [];
  const seenUrls = new Set<string>();
  const seenTitles = new Set<string>();
  for (const candidate of [...ddgResults, ...newsResults]) {
    const validUrl = parseValidatedHttpsUrl(candidate.url);
    if (!validUrl) continue;
    const urlKey = canonicalUrlKey(validUrl.toString());
    const titleKey = candidate.title.normalize("NFKC").toLowerCase();
    if (seenUrls.has(urlKey) || seenTitles.has(titleKey)) continue;
    // Drop any search result whose title/snippet collides with a Forget exclusion (including token & CJK spans).
    if (
      options?.exclusions &&
      (textMatchesExclusionLookup(candidate.title, options.exclusions) ||
        textMatchesExclusionLookup(candidate.snippet, options.exclusions))
    ) {
      continue;
    }
    seenUrls.add(urlKey);
    seenTitles.add(titleKey);
    deduped.push({ ...candidate, url: validUrl.toString() });
    if (deduped.length >= limit) break;
  }
  return deduped;
});

const verifyPublicUrlService = Effect.fn("PavraWebResearch.verifyPublicUrl")(function* (
  rawUrl: string,
): Effect.fn.Return<VerifiedPublicUrl, WebResearchError> {
  const customDns = yield* WebResearchDnsLookup;
  const dnsLookup: WebResearchDnsLookupFn =
    customDns ?? ((hostname) => NodeDnsPromises.lookup(hostname, { all: true, verbatim: true }));
  return yield* verifyPublicUrl(rawUrl, dnsLookup);
});

const fetchReadableArticleDetailed = Effect.fn("PavraWebResearch.fetchReadableArticleDetailed")(
  function* (rawUrl: string): Effect.fn.Return<FetchReadableArticleOutcome> {
    const outcome = yield* safeHttpsFetch(rawUrl).pipe(Effect.result);
    if (Result.isFailure(outcome)) {
      const reason = outcome.failure.reason;
      if (
        reason === "invalid-url" ||
        reason === "ssrf-blocked" ||
        reason === "dns-failed" ||
        reason === "too-many-redirects"
      ) {
        return { kind: "blocked", reason };
      }
      return { kind: "unavailable", reason };
    }
    const article = extractReadableArticleFromBody(outcome.success);
    if (!article) {
      return { kind: "unavailable", reason: "empty" };
    }
    return { kind: "ok", article };
  },
);

const fetchReadableArticle = Effect.fn("PavraWebResearch.fetchReadableArticle")(function* (
  rawUrl: string,
): Effect.fn.Return<ReadableArticle | null> {
  const outcome = yield* fetchReadableArticleDetailed(rawUrl);
  return outcome.kind === "ok" ? outcome.article : null;
});

export const layer = Layer.succeed(
  PavraWebResearch,
  PavraWebResearch.of({
    search,
    fetchReadableArticle,
    verifyPublicUrl: verifyPublicUrlService,
    fetchReadableArticleDetailed,
  }),
);
