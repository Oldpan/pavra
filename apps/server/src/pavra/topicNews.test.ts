import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import {
  fetchTopicNews,
  TopicNewsError,
  TopicNewsFetch,
  type TopicNewsFetchFn,
} from "./topicNews.ts";

interface CapturedRequest {
  readonly url: URL;
  readonly init: RequestInit | undefined;
  readonly headers: Headers;
}

function wrapRss(itemsXml: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>Google 新闻</title>
    <link>https://news.google.com/</link>
    <description>Google 新闻</description>
    ${itemsXml}
  </channel>
</rss>`;
}

function makeFakeFetch(
  handler: (request: CapturedRequest, callIndex: number) => Promise<Response> | Response,
): {
  readonly requests: CapturedRequest[];
  readonly fetchFn: TopicNewsFetchFn;
} {
  const requests: CapturedRequest[] = [];
  const fetchFn: TopicNewsFetchFn = async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const captured: CapturedRequest = {
      url: new URL(rawUrl),
      init,
      headers: new Headers(init?.headers),
    };
    requests.push(captured);
    return handler(captured, requests.length);
  };
  return { requests, fetchFn };
}

function rssResponse(xml: string, init?: ResponseInit): Response {
  const headers = new Headers(init?.headers);
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/rss+xml; charset=utf-8");
  }
  return new Response(xml, { status: 200, ...init, headers });
}

describe("fetchTopicNews", () => {
  const _contractCheck: (topic: string) => Effect.Effect<
    readonly {
      readonly title: string;
      readonly url: string;
      readonly publisher: string;
      readonly publishedAt: string;
    }[],
    TopicNewsError
  > = fetchTopicNews;
  void _contractCheck;

  it.effect(
    "queries the fixed Chinese Google News RSS endpoint with no cookies or tracking headers and parses items",
    () =>
      Effect.gen(function* () {
        const xml = wrapRss(`
          <item>
            <title>人工智能开源模型发布新进展 - 财新网</title>
            <link>https://news.google.com/rss/articles/CBMiTEST1?oc=5</link>
            <guid isPermaLink="false">CBMiTEST1</guid>
            <pubDate>Mon, 14 Dec 2026 08:30:00 GMT</pubDate>
            <description>&lt;a href="https://news.google.com/rss/articles/CBMiTEST1"&gt;HTML snippet&lt;/a&gt;</description>
            <source url="https://www.caixin.com">财新网</source>
          </item>
          <item>
            <title>芯片制造迈向新节点</title>
            <link>https://news.google.com/articles/chip-2026</link>
            <dc:creator>第一财经</dc:creator>
            <dc:date>2026-12-14T16:45:00+08:00</dc:date>
          </item>
        `);
        const { requests, fetchFn } = makeFakeFetch(() => rssResponse(xml));

        const items = yield* fetchTopicNews("  人工智能   芯片  ").pipe(
          Effect.provideService(TopicNewsFetch, fetchFn),
          Effect.provideService(FetchHttpClient.RequestInit, {
            redirect: "follow",
            credentials: "include",
            headers: { cookie: "session=secret", authorization: "Bearer leak" },
          }),
        );

        expect(requests).toHaveLength(1);
        const request = requests[0]!;
        expect(request.url.protocol).toBe("https:");
        expect(request.url.hostname).toBe("news.google.com");
        expect(request.url.port).toBe("");
        expect(request.url.pathname).toBe("/rss/search");
        expect(request.url.username).toBe("");
        expect(request.url.password).toBe("");
        expect([...request.url.searchParams.entries()]).toEqual([
          ["q", "人工智能 芯片"],
          ["hl", "zh-CN"],
          ["gl", "CN"],
          ["ceid", "CN:zh-Hans"],
        ]);
        expect(request.init?.method).toBe("GET");
        expect(request.init?.redirect).toBe("error");
        expect(request.init?.credentials).toBe("omit");
        expect(request.init?.cache).toBe("no-store");
        expect(request.headers.get("cookie")).toBeNull();
        expect(request.headers.get("authorization")).toBeNull();
        expect(request.headers.get("referer")).toBeNull();
        expect(request.headers.get("traceparent")).toBeNull();
        expect(request.headers.get("b3")).toBeNull();
        expect(request.headers.get("accept-language")).toBe("zh-CN,zh;q=0.9");

        expect(items).toEqual([
          {
            title: "人工智能开源模型发布新进展",
            url: "https://news.google.com/rss/articles/CBMiTEST1?oc=5",
            publisher: "财新网",
            publishedAt: "2026-12-14T08:30:00.000Z",
          },
          {
            title: "芯片制造迈向新节点",
            url: "https://news.google.com/articles/chip-2026",
            publisher: "第一财经",
            publishedAt: "2026-12-14T08:45:00.000Z",
          },
        ]);
      }),
  );

  it.effect("returns an empty list for a valid RSS channel with no items", () =>
    Effect.gen(function* () {
      const { fetchFn } = makeFakeFetch(() => new Response(wrapRss("")));
      const items = yield* fetchTopicNews("冷门测试主题").pipe(
        Effect.provideService(TopicNewsFetch, fetchFn),
      );
      expect(items).toEqual([]);
    }),
  );

  it.effect("also honors FetchHttpClient.Fetch when TopicNewsFetch is left unset", () =>
    Effect.gen(function* () {
      const xml = wrapRss(`
        <item>
          <title>云计算动态</title>
          <link>https://news.google.com/articles/cloud</link>
          <source>观察者网</source>
          <pubDate>Mon, 14 Dec 2026 09:00:00 +0800</pubDate>
        </item>
      `);
      const fakeGlobalFetch: typeof globalThis.fetch = Object.assign(async () => rssResponse(xml), {
        preconnect: () => {},
      });

      const items = yield* fetchTopicNews("云计算").pipe(
        Effect.provideService(FetchHttpClient.Fetch, fakeGlobalFetch),
      );

      expect(items).toEqual([
        {
          title: "云计算动态",
          url: "https://news.google.com/articles/cloud",
          publisher: "观察者网",
          publishedAt: "2026-12-14T01:00:00.000Z",
        },
      ]);
    }),
  );

  it.effect("rejects invalid topics without issuing any network request", () =>
    Effect.gen(function* () {
      const { requests, fetchFn } = makeFakeFetch(() => rssResponse(wrapRss("")));
      const invalidTopics = [
        "",
        "   ",
        "\u3000",
        "人工智能\n聊天记录泄露",
        "AI\r\nsecond-line",
        "AI\u2028separator",
        "AI\u2029paragraph",
        "AI\u0000null",
        "AI\twith-tab",
        "\u001b[31mANSI\u001b[0m",
        "\u200B",
        "\u202E反转主题",
        "中".repeat(81),
        "a".repeat(81),
        " ".repeat(600) + "AI",
      ];

      for (const badTopic of invalidTopics) {
        const error = yield* Effect.flip(
          fetchTopicNews(badTopic).pipe(Effect.provideService(TopicNewsFetch, fetchFn)),
        );
        expect(error).toBeInstanceOf(TopicNewsError);
        expect(error.reason).toBe("invalid-topic");
        expect(error.message).not.toContain(badTopic.trim() || "聊天记录");
      }

      expect(requests).toHaveLength(0);
    }),
  );

  it.effect(
    "accepts topics at the input limit and never lets topic text change the request host or path",
    () =>
      Effect.gen(function* () {
        const { requests, fetchFn } = makeFakeFetch(() => rssResponse(wrapRss("")));

        const eightyChars = "智".repeat(80);
        const eightyAstral = "🚀".repeat(40);
        const hostLikeTopic = "https://127.0.0.1:8080/@evil.example/rss?hl=en#frag";

        for (const topic of [eightyChars, eightyAstral, hostLikeTopic]) {
          const items = yield* fetchTopicNews(topic).pipe(
            Effect.provideService(TopicNewsFetch, fetchFn),
          );
          expect(items).toEqual([]);
        }

        expect(requests).toHaveLength(3);
        for (const [index, topic] of [eightyChars, eightyAstral, hostLikeTopic].entries()) {
          const req = requests[index]!;
          expect(req.url.origin).toBe("https://news.google.com");
          expect(req.url.pathname).toBe("/rss/search");
          expect(req.url.searchParams.get("q")).toBe(topic);
        }
      }),
  );

  it.effect("uses only Google News article permalinks and deduplicates by title and URL", () =>
    Effect.gen(function* () {
      const article = "https://news.google.com/rss/articles/CBMiTEST1";
      const row = (url: string, title: string, when = "Mon, 14 Dec 2026 08:30:00 GMT") =>
        "<item><title>" +
        title +
        "</title><link>" +
        url +
        "</link><pubDate>" +
        when +
        "</pubDate><source>日报</source></item>";
      const xml = wrapRss(
        [
          row(article, "今日动态"),
          row(article, "其他标题"),
          row(article + "2", "今日动态"),
          row("https://elsewhere.example/p", "外部链接"),
          row("https://news.google.com.evil.example/articles/1", "伪造域名"),
          row("http://news.google.com/articles/1", "非加密"),
          row("https://news.google.com/url?q=https://other.example", "跳转"),
          row("https://user:pass@news.google.com/articles/1", "带凭据"),
          row("https://news.google.com:8443/articles/1", "其他端口"),
          row("https://news.google.com/articles/1", "无日期", ""),
          row("https://news.google.com/articles/2", "错误日期", "not a date GMT"),
          row("https://news.google.com/articles/3", "不存在的日期", "31 Feb 2026 08:30:00 GMT"),
          row("https://news.google.com/articles/4", "非法闰年", "2026-02-29T08:00:00Z"),
          row("https://@news.google.com/articles/5", "空用户名"),
          row("blob:https://news.google.com/articles/6", "错误协议"),
          row("https://news.google.com/read/abc", "第二条"),
        ].join(""),
      );
      const { requests, fetchFn } = makeFakeFetch(() => rssResponse(xml));
      const items = yield* fetchTopicNews("新闻").pipe(
        Effect.provideService(TopicNewsFetch, fetchFn),
      );
      expect(items.map((item) => item.title)).toEqual(["今日动态", "第二条"]);
      expect(requests).toHaveLength(1);
    }),
  );

  it.effect(
    "sanitizes HTML, scripts, double-encoded tags, ANSI escapes, BiDi controls, and enforces length and item limits",
    () =>
      Effect.gen(function* () {
        const longTitle = "🚀".repeat(170);
        const longPublisher = "媒".repeat(120);
        const extraItems = Array.from(
          { length: 20 },
          (_, index) => `
            <item>
              <title>条目 ${index + 1}</title>
              <link>https://news.google.com/rss/articles/item-${index + 1}</link>
              <source>来源 ${index + 1}</source>
              <pubDate>Mon, 14 Dec 2026 11:${String(index).padStart(2, "0")}:00 GMT</pubDate>
            </item>
          `,
        ).join("\n");

        const xml = wrapRss(`
          <item>
            <title><![CDATA[<!-- note --><script>alert(1)</script><style>p{color:red}</style>&#x1b;[31m<b>重磅</b><br/>A &lt; B &amp; C &gt; D &lt;svg/onload=alert(1)&gt; &nbsp; &#x202e;&#7;\u007f\u009b&constructor;<img src=x onerror=alert(1)]]></title>
            <link>https://news.google.com/rss/articles/sanitized</link>
            <source><![CDATA[<i>财经</i>&#27;]0;title&#7;\r\n<script>bad()</script>网\u2066]]></source>
            <pubDate>Mon, 14 Dec 2026 12:00:00 GMT</pubDate>
          </item>
          <item>
            <title>&amp;lt;script&amp;gt;evil()&amp;lt;/script&amp;gt;双层转义标题&amp;lt;b&amp;gt;安全&amp;lt;/b&amp;gt;</title>
            <link>https://news.google.com/rss/articles/double-encoded</link>
            <source>新华网</source>
            <pubDate>Mon, 14 Dec 2026 12:00:30 GMT</pubDate>
          </item>
          <item>
            <title>${longTitle}</title>
            <link>https://news.google.com/rss/articles/long</link>
            <source>${longPublisher}</source>
            <pubDate>Mon, 14 Dec 2026 12:01:00 GMT</pubDate>
          </item>
          ${extraItems}
        `);
        const { fetchFn } = makeFakeFetch(() => rssResponse(xml));

        const items = yield* fetchTopicNews("安全").pipe(
          Effect.provideService(TopicNewsFetch, fetchFn),
        );

        expect(items).toHaveLength(12);
        expect(items[0]).toEqual({
          title: "重磅 A < B & C > D &constructor;",
          url: "https://news.google.com/rss/articles/sanitized",
          publisher: "财经 网",
          publishedAt: "2026-12-14T12:00:00.000Z",
        });
        expect(items[1]).toEqual({
          title: "双层转义标题安全",
          url: "https://news.google.com/rss/articles/double-encoded",
          publisher: "新华网",
          publishedAt: "2026-12-14T12:00:30.000Z",
        });
        expect(Array.from(items[2]!.title)).toHaveLength(160);
        expect(items[2]!.title.endsWith("…")).toBe(true);
        expect(items[2]!.title.isWellFormed()).toBe(true);
        expect(Array.from(items[2]!.publisher)).toHaveLength(80);
        expect(items[2]!.publisher.endsWith("…")).toBe(true);
      }),
  );

  it.effect(
    "rejects redirects, non-200 statuses, and network failures without leaking details",
    () =>
      Effect.gen(function* () {
        const secretTopic = "私密主题校验词";

        const redirectStatus = yield* Effect.flip(
          fetchTopicNews(secretTopic).pipe(
            Effect.provideService(
              TopicNewsFetch,
              makeFakeFetch(
                () =>
                  new Response(null, {
                    status: 302,
                    headers: { location: "https://evil.example" },
                  }),
              ).fetchFn,
            ),
          ),
        );
        expect(redirectStatus.reason).toBe("redirect");
        expect(redirectStatus.status).toBe(302);
        expect(redirectStatus.message).not.toContain(secretTopic);

        const redirectError = yield* Effect.flip(
          fetchTopicNews(secretTopic).pipe(
            Effect.provideService(
              TopicNewsFetch,
              makeFakeFetch(() =>
                Promise.reject(
                  new TypeError("fetch failed", { cause: new Error("unexpected redirect") }),
                ),
              ).fetchFn,
            ),
          ),
        );
        expect(redirectError.reason).toBe("redirect");
        expect(redirectError.cause).toBeUndefined();
        expect(redirectError.message).not.toContain("unexpected redirect");

        const redirectedResponse = new Response(wrapRss(""), { status: 200 });
        Object.defineProperty(redirectedResponse, "redirected", { value: true });
        const redirectedFlagError = yield* Effect.flip(
          fetchTopicNews(secretTopic).pipe(
            Effect.provideService(TopicNewsFetch, makeFakeFetch(() => redirectedResponse).fetchFn),
          ),
        );
        expect(redirectedFlagError.reason).toBe("redirect");

        const crossOriginResponse = new Response(wrapRss(""), { status: 200 });
        Object.defineProperty(crossOriginResponse, "url", {
          value: "https://evil.example/rss/search?q=test",
        });
        const crossOriginError = yield* Effect.flip(
          fetchTopicNews(secretTopic).pipe(
            Effect.provideService(TopicNewsFetch, makeFakeFetch(() => crossOriginResponse).fetchFn),
          ),
        );
        expect(crossOriginError.reason).toBe("redirect");

        const statusError = yield* Effect.flip(
          fetchTopicNews(secretTopic).pipe(
            Effect.provideService(
              TopicNewsFetch,
              makeFakeFetch(() => new Response("rate limited payload", { status: 429 })).fetchFn,
            ),
          ),
        );
        expect(statusError.reason).toBe("http-status");
        expect(statusError.status).toBe(429);
        expect(statusError.message).not.toContain("rate limited payload");
        expect(statusError.message).not.toContain(secretTopic);

        const networkError = yield* Effect.flip(
          fetchTopicNews(secretTopic).pipe(
            Effect.provideService(
              TopicNewsFetch,
              makeFakeFetch(() => Promise.reject(new Error("ECONNREFUSED 10.0.0.5:443"))).fetchFn,
            ),
          ),
        );
        expect(networkError.reason).toBe("network");
        expect(networkError.message).not.toContain("10.0.0.5");
        expect(networkError.message).not.toContain(secretTopic);
      }),
  );

  it.effect(
    "enforces the request timeout for both stalled fetch and stalled response streams",
    () =>
      Effect.gen(function* () {
        let fetchSignal: AbortSignal | undefined;
        const stalledFetch: TopicNewsFetchFn = (_input, init) => {
          fetchSignal = init?.signal ?? undefined;
          return new Promise<Response>(() => {});
        };

        const fetchFiber = yield* Effect.forkChild(
          Effect.flip(
            fetchTopicNews("人工智能").pipe(Effect.provideService(TopicNewsFetch, stalledFetch)),
          ),
        );
        yield* TestClock.adjust("10 seconds");
        const fetchTimeout = yield* Fiber.join(fetchFiber);

        expect(fetchTimeout.reason).toBe("timeout");
        expect(fetchSignal?.aborted).toBe(true);

        let streamSignal: AbortSignal | undefined;
        let streamCancelled = false;
        const stalledBodyFetch: TopicNewsFetchFn = async (_input, init) => {
          streamSignal = init?.signal ?? undefined;
          return new Response(
            new ReadableStream(
              {
                pull() {
                  return new Promise(() => {});
                },
                cancel() {
                  streamCancelled = true;
                },
              },
              { highWaterMark: 0 },
            ),
            { status: 200, headers: { "content-type": "application/xml" } },
          );
        };

        const streamFiber = yield* Effect.forkChild(
          Effect.flip(
            fetchTopicNews("人工智能").pipe(
              Effect.provideService(TopicNewsFetch, stalledBodyFetch),
            ),
          ),
        );
        yield* TestClock.adjust("10 seconds");
        const streamTimeout = yield* Fiber.join(streamFiber);

        expect(streamTimeout.reason).toBe("timeout");
        expect(streamSignal?.aborted).toBe(true);
        expect(streamCancelled).toBe(true);
      }),
  );

  it.effect("rejects oversized responses by content-length and while streaming", () =>
    Effect.gen(function* () {
      let bodyPulled = false;
      const declaredTooLarge = new Response(
        new ReadableStream(
          {
            pull() {
              bodyPulled = true;
            },
          },
          { highWaterMark: 0 },
        ),
        {
          status: 200,
          headers: {
            "content-type": "application/rss+xml",
            "content-length": String(512 * 1024 + 1),
          },
        },
      );
      const declaredError = yield* Effect.flip(
        fetchTopicNews("新能源").pipe(
          Effect.provideService(TopicNewsFetch, makeFakeFetch(() => declaredTooLarge).fetchFn),
        ),
      );
      expect(declaredError.reason).toBe("response-too-large");
      expect(bodyPulled).toBe(false);

      let chunksSent = 0;
      let cancelled = false;
      const chunk = new Uint8Array(128 * 1024).fill(0x20);
      const streamingTooLarge = new Response(
        new ReadableStream({
          pull(controller) {
            chunksSent += 1;
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200, headers: { "content-type": "application/xml" } },
      );

      const streamError = yield* Effect.flip(
        fetchTopicNews("新能源").pipe(
          Effect.provideService(TopicNewsFetch, makeFakeFetch(() => streamingTooLarge).fetchFn),
        ),
      );
      expect(streamError.reason).toBe("response-too-large");
      expect(chunksSent).toBeLessThanOrEqual(6);
      expect(cancelled).toBe(true);
    }),
  );

  it.effect(
    "rejects non-XML content types, empty feeds, malformed XML, DOCTYPE, and deep XML",
    () =>
      Effect.gen(function* () {
        const deepOpen = "<a>".repeat(35);
        const deepClose = "</a>".repeat(35);
        const manyNodes = "<x/>".repeat(10_005);
        const cases: readonly Response[] = [
          new Response("<html><body>captive portal</body></html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
          new Response('{"items":[]}', {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
          rssResponse(""),
          rssResponse("<rss><channel><item><title>unclosed"),
          rssResponse(
            `<!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss><channel></channel></rss>`,
          ),
          rssResponse("<html><body>not rss</body></html>"),
          rssResponse(`<rss><channel>${deepOpen}x${deepClose}</channel></rss>`),
          rssResponse(`<rss><channel>${manyNodes}</channel></rss>`),
          rssResponse(`<rss><channel><item><title>raw\u0007control</title></item></channel></rss>`),
        ];

        for (const response of cases) {
          const error = yield* Effect.flip(
            fetchTopicNews("半导体").pipe(
              Effect.provideService(TopicNewsFetch, makeFakeFetch(() => response).fetchFn),
            ),
          );
          expect(error.reason).toBe("invalid-feed");
        }
      }),
  );
});
