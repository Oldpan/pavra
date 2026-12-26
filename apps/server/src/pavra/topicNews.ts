import { pavraNewsUrl, pavraTopicQuery } from "@t3tools/shared/pavra/news";
import { characterEntities } from "character-entities";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";
import { SaxesParser } from "saxes";

const GOOGLE_NEWS_RSS_SEARCH_URL = "https://news.google.com/rss/search";
const GOOGLE_NEWS_ORIGIN = "https://news.google.com";
const GOOGLE_NEWS_PATHNAME = "/rss/search";
const GOOGLE_NEWS_LOCALE_PARAMS = [
  ["hl", "zh-CN"],
  ["gl", "CN"],
  ["ceid", "CN:zh-Hans"],
] as const;

const REQUEST_TIMEOUT = Duration.seconds(10);
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_ITEMS = 12;
const MAX_TITLE_LENGTH = 160;
const MAX_PUBLISHER_LENGTH = 80;
const MAX_FIELD_RAW_CHARS = 4096;
const MAX_XML_DEPTH = 32;
const MAX_XML_NODES = 10_000;

const ANSI_ESCAPE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const HTML_HIDDEN_BLOCK = /<(script|style)(?=[\s/>])[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const HTML_BREAK_TAG = /<\/?(?:br|p|div|li|tr|td|th|h[1-6]|blockquote|hr)(?=[\s/>])[^>]*>/gi;
const HTML_TAG = /<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:[\s/][^>]*)?>/g;
const HTML_UNCLOSED_TAG = /<[a-zA-Z][a-zA-Z0-9:-]*[\s/][^>]*$/;
const HTML_ENTITY = /&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/g;
const WHITESPACE_EQUIVALENT = /[\r\n\t\v\f\u0085\u00A0\u2028\u2029\u3000]+/g;
const STRIPPED_INVISIBLE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

const ALLOWED_MEDIA_TYPES = new Set([
  "",
  "application/rss+xml",
  "application/xml",
  "text/xml",
  "text/plain",
]);

export interface TopicNewsItem {
  readonly title: string;
  readonly url: string;
  readonly publisher: string;
  readonly publishedAt: string;
}

const TopicNewsErrorReasonSchema = Schema.Literals([
  "invalid-topic",
  "network",
  "timeout",
  "redirect",
  "http-status",
  "response-too-large",
  "invalid-feed",
]);

export type TopicNewsErrorReason = typeof TopicNewsErrorReasonSchema.Type;

export class TopicNewsError extends Schema.TaggedError<TopicNewsError>()("TopicNewsError", {
  reason: TopicNewsErrorReasonSchema,
  status: Schema.optional(Schema.Number),
}) {
  override get message(): string {
    switch (this.reason) {
      case "invalid-topic":
        return "Topic must be a non-empty single line up to 80 characters.";
      case "timeout":
        return "Topic news request timed out.";
      case "redirect":
        return "Topic news source returned a redirect.";
      case "http-status":
        return this.status !== undefined
          ? `Topic news source returned HTTP ${this.status}.`
          : "Topic news source returned an unexpected HTTP status.";
      case "response-too-large":
        return "Topic news response exceeded the size limit.";
      case "invalid-feed":
        return "Topic news response was not a valid RSS feed.";
      case "network":
        return "Topic news request failed.";
    }
  }
}

const isTopicNewsError = Schema.is(TopicNewsError);

export type TopicNewsFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export const TopicNewsFetch = Context.Reference<TopicNewsFetchFn | undefined>(
  "t3/pavra/TopicNewsFetch",
  {
    defaultValue: () => undefined,
  },
);

function toGlobalFetch(fetchFn: TopicNewsFetchFn): typeof globalThis.fetch {
  return Object.assign(
    (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => fetchFn(input, init),
    { preconnect: () => {} },
  );
}

function buildSearchUrl(topic: string): URL {
  const url = new URL(GOOGLE_NEWS_RSS_SEARCH_URL);
  url.searchParams.set("q", topic);
  for (const [key, value] of GOOGLE_NEWS_LOCALE_PARAMS) {
    url.searchParams.set(key, value);
  }
  return url;
}

function isRedirectCause(cause: unknown): boolean {
  for (let current = cause, depth = 0; current !== undefined && depth < 4; depth += 1) {
    if (current instanceof Error) {
      if (/redirect/i.test(current.message)) return true;
      current = current.cause;
      continue;
    }
    if (typeof current === "object" && current !== null && "cause" in current) {
      current = (current as { readonly cause?: unknown }).cause;
      continue;
    }
    break;
  }
  return false;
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

function stripHtmlMarkup(input: string): string {
  return input
    .replace(HTML_COMMENT, "")
    .replace(HTML_HIDDEN_BLOCK, "")
    .replace(HTML_BREAK_TAG, " ")
    .replace(HTML_TAG, "")
    .replace(HTML_UNCLOSED_TAG, "");
}

function sanitizePlainText(raw: string): string {
  const withoutAnsi = raw.replace(ANSI_ESCAPE, "");
  const decoded = decodeHtmlEntities(stripHtmlMarkup(withoutAnsi)).replace(ANSI_ESCAPE, "");
  return stripHtmlMarkup(decoded)
    .replace(WHITESPACE_EQUIVALENT, " ")
    .replace(STRIPPED_INVISIBLE, "")
    .replace(/ +/g, " ")
    .trim();
}

function truncateCodePoints(text: string, maxLength: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxLength) return text;
  const sliced = chars
    .slice(0, maxLength - 1)
    .join("")
    .trimEnd();
  return `${sliced}…`;
}

// Date.parse normalizes Feb 31 and other invalid calendar days. Check the local
// date in the source timezone before letting the parser apply the UTC offset.
function publicationTime(value: string) {
  const iso = /^(\d{4})-(\d{2})-(\d{2})T/iu.exec(value);
  const rss =
    /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+)?(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+/iu.exec(value);
  if ((!iso && !rss) || !/(?:GMT|UTC|[+-]\d\d:?\d\d|Z)$/iu.test(value)) return null;
  const year = Number(iso?.[1] ?? rss?.[3]);
  const month = iso
    ? Number(iso[2])
    : "jan feb mar apr may jun jul aug sep oct nov dec".split(" ").indexOf(rss![2]!.toLowerCase()) +
      1;
  const day = Number(iso?.[3] ?? rss?.[1]);
  const february = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  const days = [0, 31, february, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > (days[month] ?? 0)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

// The fixed source uses RSS 2.0. Only direct fields on channel items are
// relevant. Never follow enclosure, publisher, embedded markup or guid links.
function parseRssFeedSync(xml: string): readonly TopicNewsItem[] {
  const stack: string[] = [];
  const items: TopicNewsItem[] = [];
  const seenLinks = new Set<string>();
  const seenTitles = new Set<string>();
  let nodes = 0;
  let sawChannel = false;
  const fields = new Map<string, string>();
  const invalid = (): never => {
    throw new TopicNewsError({ reason: "invalid-feed" });
  };
  const parser = new SaxesParser({ xmlns: false });
  parser.on("doctype", invalid);
  parser.on("opentag", ({ name }) => {
    if (++nodes > MAX_XML_NODES || stack.length >= MAX_XML_DEPTH) invalid();
    if (stack.length === 0 && name !== "rss") invalid();
    if (stack.length === 1 && name === "channel") sawChannel = true;
    if (stack.length === 2 && name === "item") fields.clear();
    stack.push(name);
  });
  const text = (value: string) => {
    if (stack.length !== 4 || stack[1] !== "channel" || stack[2] !== "item") return;
    const tag = stack[3]!;
    if (!["title", "source", "link", "pubDate", "dc:creator", "dc:date"].includes(tag)) return;
    fields.set(tag, ((fields.get(tag) ?? "") + value).slice(0, MAX_FIELD_RAW_CHARS));
  };
  parser.on("text", text);
  parser.on("cdata", text);
  parser.on("closetag", () => {
    const name = stack.pop();
    if (
      name !== "item" ||
      stack.length !== 2 ||
      stack[1] !== "channel" ||
      items.length >= MAX_ITEMS
    )
      return;
    const url = pavraNewsUrl(fields.get("link") ?? "");
    if (!url || seenLinks.has(url)) return;
    const date = (fields.get("pubDate") ?? fields.get("dc:date") ?? "").trim();
    const time = publicationTime(date);
    if (time === null) return;
    const publisher = sanitizePlainText(fields.get("source") ?? fields.get("dc:creator") ?? "");
    const title = sanitizePlainText(fields.get("title") ?? "");
    if (!publisher || !title) return;
    const suffix = " - " + publisher;
    const headline = title.endsWith(suffix) ? title.slice(0, -suffix.length).trim() : title;
    const key = (headline + "\0" + publisher).normalize("NFKC").toLowerCase();
    if (!headline || seenTitles.has(key)) return;
    seenLinks.add(url);
    seenTitles.add(key);
    items.push({
      url,
      title: truncateCodePoints(headline, MAX_TITLE_LENGTH),
      publisher: truncateCodePoints(publisher, MAX_PUBLISHER_LENGTH),
      publishedAt: DateTime.formatIso(DateTime.makeUnsafe(time)),
    });
  });
  parser.write(xml).close();
  if (!sawChannel) invalid();
  return items;
}

function hasUnexpectedResponseUrl(rawUrl: string): boolean {
  if (rawUrl === "") return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin !== GOOGLE_NEWS_ORIGIN || parsed.pathname !== GOOGLE_NEWS_PATHNAME;
  } catch {
    return true;
  }
}

// Per-request helper covered by `PavraTopicNews.fetchTopicNews`'s span.
const readBoundedResponseText = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const declaredLength = response.headers["content-length"]?.trim();
  if (declaredLength !== undefined && declaredLength !== "") {
    if (!/^\d+$/.test(declaredLength)) {
      return yield* new TopicNewsError({ reason: "invalid-feed" });
    }
    const expectedBytes = Number(declaredLength);
    if (!Number.isSafeInteger(expectedBytes) || expectedBytes > MAX_RESPONSE_BYTES) {
      return yield* new TopicNewsError({ reason: "response-too-large" });
    }
  }

  const chunks: Uint8Array[] = [];
  const totalBytes = yield* Stream.runFoldEffect(
    response.stream,
    () => 0,
    (bytesRead, chunk) => {
      const nextBytes = bytesRead + chunk.byteLength;
      if (nextBytes > MAX_RESPONSE_BYTES) {
        return Effect.fail(new TopicNewsError({ reason: "response-too-large" }));
      }
      chunks.push(chunk);
      return Effect.succeed(nextBytes);
    },
  ).pipe(
    Effect.mapError((cause) => {
      if (isTopicNewsError(cause)) return cause;
      if (HttpClientError.isHttpClientError(cause) && cause.reason._tag === "EmptyBodyError") {
        return new TopicNewsError({ reason: "invalid-feed" });
      }
      return new TopicNewsError({ reason: "network" });
    }),
  );

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(combined);
});

export const fetchTopicNews = Effect.fn("PavraTopicNews.fetchTopicNews")(function* (
  topic: string,
): Effect.fn.Return<readonly TopicNewsItem[], TopicNewsError> {
  const normalizedTopic = pavraTopicQuery(topic);
  if (normalizedTopic === null) {
    return yield* new TopicNewsError({ reason: "invalid-topic" });
  }

  const requestUrl = buildSearchUrl(normalizedTopic);
  if (requestUrl.origin !== GOOGLE_NEWS_ORIGIN || requestUrl.pathname !== GOOGLE_NEWS_PATHNAME) {
    return yield* new TopicNewsError({ reason: "invalid-topic" });
  }

  const customFetch = yield* TopicNewsFetch;

  const xmlText = yield* Effect.scoped(
    Effect.gen(function* () {
      const http = HttpClient.withScope(yield* HttpClient.HttpClient);
      const request = HttpClientRequest.get(requestUrl).pipe(
        HttpClientRequest.setHeaders({
          accept: "application/rss+xml, application/xml;q=0.9, text/xml;q=0.8",
          "accept-language": "zh-CN,zh;q=0.9",
        }),
      );
      const requestEffect = http.execute(request);
      const configuredRequest =
        customFetch !== undefined
          ? requestEffect.pipe(
              Effect.provideService(FetchHttpClient.Fetch, toGlobalFetch(customFetch)),
            )
          : requestEffect;
      const response = yield* configuredRequest.pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
        }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.provideService(UrlParams.CurrentRedactedNames, ["q"]),
        Effect.mapError(
          (cause) =>
            new TopicNewsError({
              reason: isRedirectCause(cause) ? "redirect" : "network",
            }),
        ),
      );

      const webResponse = Option.getOrUndefined(HttpClientResponse.toWeb(response));
      if (
        (response.status >= 300 && response.status < 400) ||
        webResponse?.redirected === true ||
        webResponse?.type === "opaqueredirect" ||
        (webResponse !== undefined && hasUnexpectedResponseUrl(webResponse.url))
      ) {
        return yield* new TopicNewsError({ reason: "redirect", status: response.status });
      }

      if (response.status !== 200) {
        return yield* new TopicNewsError({ reason: "http-status", status: response.status });
      }

      const contentType = response.headers["content-type"];
      if (contentType !== undefined) {
        const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
        if (!ALLOWED_MEDIA_TYPES.has(mediaType)) {
          return yield* new TopicNewsError({ reason: "invalid-feed" });
        }
      }

      return yield* readBoundedResponseText(response);
    }),
  ).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.timeoutOrElse({
      duration: REQUEST_TIMEOUT,
      orElse: () => Effect.fail(new TopicNewsError({ reason: "timeout" })),
    }),
  );

  return yield* Effect.try({
    try: () => parseRssFeedSync(xmlText),
    catch: (cause) =>
      isTopicNewsError(cause) ? cause : new TopicNewsError({ reason: "invalid-feed" }),
  });
});
