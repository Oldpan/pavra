// oxlint-disable effecttsgo/node-builtin-import -- Phase 2B unit & integration tests verify 0o600 sidecar permissions and v2.18.1 rollback cleanliness directly via node:fs/promises and node:crypto.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId, type IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { PavraRoutineProposal, PavraRoutineSpec } from "@t3tools/contracts/pavraRoutines";
import type { PavraWorkspaceUpdate } from "@t3tools/contracts/pavraWorkspace";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { createModelSelection } from "@t3tools/shared/model";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { Scheduler } from "../scheduling/Scheduler.ts";
import { assistantHome } from "./assistantHome.ts";
import { assistantWorkspaceStore, sideChatThreadId } from "./assistantWorkspace.ts";
import { feedBriefFile } from "./feedBriefStore.ts";
import { shouldSynthesizeTasteProjection } from "./feedResearch.ts";
import { defaultFeedTaste, feedTasteFile } from "./feedTasteStore.ts";
import { goalBookkeepingPaths, goalBookkeepingStore } from "./goalBookkeepingStore.ts";
import { ideaExecutionsPaths, ideaExecutionsStore } from "./ideaExecutionsStore.ts";
import { conversationFile, editorId, pageFile } from "./journalStore.ts";
import * as JournalWriter from "./JournalWriter.ts";
import { buildForgetPlan, executeForgetSweep } from "./memoryForget.ts";
import { fingerprintMemoryContent } from "./memoryRedaction.ts";
import { buildExclusionLookup, memoryVersionStore } from "./memoryVersioning.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import { PavraBackgroundRunner } from "./PavraBackgroundRunner.ts";
import * as PavraGoalBookkeepingService from "./PavraGoalBookkeepingService.ts";
import * as PavraJournalService from "./PavraJournalService.ts";
import { PavraRoutines } from "./PavraRoutines.ts";
import { PavraTaskEngine } from "./PavraTaskEngine.ts";
import {
  buildBilingualGoogleNewsUrl,
  extractReadableArticleFromBody,
  isPublicIpAddress,
  isPublicIpv4,
  isPublicIpv6,
  isWebResearchError,
  layer as pavraWebResearchLayer,
  parseDuckDuckGoHtml,
  parseValidatedHttpsUrl,
  PavraWebResearch,
  safeHttpsFetch,
  sanitizeOutboundSearchQuery,
  WEB_RESEARCH_MAX_ARTICLE_CHARS,
  WEB_RESEARCH_MAX_BODY_BYTES,
  WEB_RESEARCH_MAX_REDIRECTS,
  WEB_RESEARCH_TIMEOUT_MS,
  WebResearchDnsLookup,
  WebResearchFetch,
  type DnsAddressRecord,
  type WebResearchFetchFn,
} from "./pavraWebResearch.ts";
import { taskKey } from "./taskLedger.ts";

const MODEL_SELECTION = createModelSelection(ProviderInstanceId.make("codex-test"), "gpt-5.4");
const NOW_ISO = "2026-12-26T10:00:00.000Z" as IsoDateTime;

const Base2181ConversationItemSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  detail: Schema.String,
  updatedAt: Schema.String,
  reason: Schema.String,
  source: Schema.Unknown,
});
const decodeBase2181ConversationItem = Schema.decodeUnknownSync(Base2181ConversationItemSchema, {
  onExcessProperty: "error",
});

function makeExclusion(input: {
  readonly scopeKey: string;
  readonly text: string;
  readonly nowIso?: IsoDateTime;
}) {
  const now = input.nowIso ?? NOW_ISO;
  return {
    id: NodeCrypto.randomUUID(),
    scopeKey: input.scopeKey,
    contentHash: fingerprintMemoryContent(input.text),
    normalizedV2: true as const,
    createdAt: now,
  };
}

describe("Phase 2B — SSRF-Safe Web Research, 2-Stage Feed & Taste Projection, Scored Executable Ideas, Autonomous Goal Bookkeeping & Forget Scrubbing", () => {
  it.effect(
    "pavraWebResearch: blocks SSRF IPs/schemes/DNS/redirects, enforces size/content-type/redirect caps, sanitizes outbound queries, and extracts bilingual EN+ZH search & readable articles with zero live internet calls",
    () =>
      Effect.gen(function* () {
        expect(WEB_RESEARCH_TIMEOUT_MS).toBeLessThanOrEqual(8_000);
        expect(WEB_RESEARCH_MAX_BODY_BYTES).toBe(512 * 1024);
        expect(WEB_RESEARCH_MAX_REDIRECTS).toBe(3);
        expect(WEB_RESEARCH_MAX_ARTICLE_CHARS).toBe(4_000);

        // 1. IPv4 & IPv6 SSRF literal checks
        for (const privateV4 of [
          "127.0.0.1",
          "10.0.0.1",
          "172.16.0.1",
          "192.168.1.42",
          "169.254.169.254",
          "100.64.0.1",
          "0.0.0.0",
          "224.0.0.1",
        ]) {
          expect(isPublicIpv4(privateV4)).toBe(false);
          expect(isPublicIpAddress(privateV4)).toBe(false);
          expect(parseValidatedHttpsUrl(`https://${privateV4}/secret`)).toBeNull();
        }
        expect(isPublicIpv4("93.184.216.34")).toBe(true);
        expect(isPublicIpAddress("1.1.1.1")).toBe(true);

        for (const privateV6 of [
          "::1",
          "::",
          "fc00::1",
          "fd12::1",
          "fe80::1",
          "::ffff:127.0.0.1",
          "::ffff:169.254.169.254",
        ]) {
          expect(isPublicIpv6(privateV6)).toBe(false);
          expect(isPublicIpAddress(privateV6)).toBe(false);
          expect(parseValidatedHttpsUrl(`https://[${privateV6}]/metadata`)).toBeNull();
        }
        expect(isPublicIpv6("2606:2800:220:1:248:1893:25c8:1946")).toBe(true);

        // Scheme & hostname checks
        expect(parseValidatedHttpsUrl("http://example.com/news")).toBeNull();
        expect(parseValidatedHttpsUrl("https://localhost/admin")).toBeNull();
        expect(parseValidatedHttpsUrl("https://spark.local/api")).toBeNull();
        expect(parseValidatedHttpsUrl("https://metadata.google.internal/")).toBeNull();
        expect(parseValidatedHttpsUrl("https://user:pass@example.com/")).toBeNull();
        expect(parseValidatedHttpsUrl("https://example.com/article")?.href).toBe(
          "https://example.com/article",
        );

        // 2. DNS-resolved private IP is blocked BEFORE fetch is ever invoked
        let fetchCalled = 0;
        const neverFetch: WebResearchFetchFn = async () => {
          fetchCalled += 1;
          return new Response("should not happen", {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        };
        const privateDns = async (): Promise<readonly DnsAddressRecord[]> => [
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.8", family: 4 },
        ];
        const dnsBlockedExit = yield* safeHttpsFetch("https://rebind.example.com/post").pipe(
          Effect.provideService(WebResearchDnsLookup, privateDns),
          Effect.provideService(WebResearchFetch, neverFetch),
          Effect.exit,
        );
        expect(Exit.isFailure(dnsBlockedExit)).toBe(true);
        if (Exit.isFailure(dnsBlockedExit)) {
          const failure = dnsBlockedExit.cause.reasons[0];
          expect(failure?._tag).toBe("Fail");
          if (failure?._tag === "Fail") {
            expect(isWebResearchError(failure.error)).toBe(true);
            if (isWebResearchError(failure.error)) {
              expect(failure.error.reason).toBe("ssrf-blocked");
            }
          }
        }
        expect(fetchCalled).toBe(0);

        // 3. Redirect to private DNS host is blocked BEFORE second hop fetches
        const fetchedUrls: string[] = [];
        const redirectFetch: WebResearchFetchFn = async (input) => {
          const u =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          fetchedUrls.push(u);
          if (u === "https://public.example.com/start") {
            return new Response(null, {
              status: 302,
              headers: { location: "https://internal-hop.example.com/meta" },
            });
          }
          return new Response("secret metadata", {
            status: 200,
            headers: { "content-type": "text/plain" },
          });
        };
        const hopDns = async (host: string): Promise<readonly DnsAddressRecord[]> =>
          host === "internal-hop.example.com"
            ? [{ address: "169.254.169.254", family: 4 }]
            : [{ address: "93.184.216.34", family: 4 }];
        const redirectBlockedExit = yield* safeHttpsFetch("https://public.example.com/start").pipe(
          Effect.provideService(WebResearchDnsLookup, hopDns),
          Effect.provideService(WebResearchFetch, redirectFetch),
          Effect.exit,
        );
        expect(Exit.isFailure(redirectBlockedExit)).toBe(true);
        expect(fetchedUrls).toEqual(["https://public.example.com/start"]);

        // 4. Too many redirects (> 3 hops)
        const loopFetch: WebResearchFetchFn = async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://public.example.com/next" },
          });
        const publicDns = async (): Promise<readonly DnsAddressRecord[]> => [
          { address: "93.184.216.34", family: 4 },
        ];
        const tooManyExit = yield* safeHttpsFetch("https://public.example.com/next").pipe(
          Effect.provideService(WebResearchDnsLookup, publicDns),
          Effect.provideService(WebResearchFetch, loopFetch),
          Effect.exit,
        );
        expect(Exit.isFailure(tooManyExit)).toBe(true);

        // 5. Unsupported content-type (application/json) & oversized body (> 512 KiB)
        const jsonFetch: WebResearchFetchFn = async () =>
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        const badTypeExit = yield* safeHttpsFetch("https://public.example.com/api").pipe(
          Effect.provideService(WebResearchDnsLookup, publicDns),
          Effect.provideService(WebResearchFetch, jsonFetch),
          Effect.exit,
        );
        expect(Exit.isFailure(badTypeExit)).toBe(true);

        const hugeFetch: WebResearchFetchFn = async () =>
          new Response("x".repeat(WEB_RESEARCH_MAX_BODY_BYTES + 1024), {
            status: 200,
            headers: { "content-type": "text/plain" },
          });
        const hugeExit = yield* safeHttpsFetch("https://public.example.com/huge").pipe(
          Effect.provideService(WebResearchDnsLookup, publicDns),
          Effect.provideService(WebResearchFetch, hugeFetch),
          Effect.exit,
        );
        expect(Exit.isFailure(hugeExit)).toBe(true);

        // 6. Outbound query sanitizer strips secrets, emails, phones, local paths, medical/PII, and Forget exclusions
        const forgetBindingId = NodeCrypto.randomUUID();
        const forgetLookup = buildExclusionLookup(
          {
            version: 1,
            bindingId: forgetBindingId,
            exclusions: [
              makeExclusion({
                scopeKey: `binding:${forgetBindingId}`,
                text: "secret project omega",
              }),
            ],
          },
          ThreadId.make("pavra-assistant-main"),
        );
        expect(
          sanitizeOutboundSearchQuery(
            "Rust release notes sk-live-secret123456789012345 alice@example.com +1 415-555-0199 /Users/alice/private.txt",
            forgetLookup,
          ),
        ).toBe("Rust release notes");
        expect(
          sanitizeOutboundSearchQuery("my diabetes diagnosis and blood pressure medication"),
        ).toBeNull();
        expect(
          sanitizeOutboundSearchQuery("secret project omega roadmap", forgetLookup),
        ).toBeNull();
        expect(sanitizeOutboundSearchQuery("   ")).toBeNull();

        // 7. Bilingual Google News RSS URLs (EN vs ZH) & DuckDuckGo HTML parsing + readable extraction
        const enNewsUrl = buildBilingualGoogleNewsUrl("TypeScript 6 release");
        expect(enNewsUrl.url.href).toContain("hl=en-US");
        expect(enNewsUrl.url.href).toContain("gl=US");
        expect(enNewsUrl.acceptLanguage).toContain("en-US");
        const zhNewsUrl = buildBilingualGoogleNewsUrl("人工智能 开源模型");
        expect(zhNewsUrl.url.href).toContain("hl=zh-CN");
        expect(zhNewsUrl.url.href).toContain("gl=CN");
        expect(zhNewsUrl.acceptLanguage).toContain("zh-CN");

        const ddgHtml = `
          <html><body>
            <div class="result">
              <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2Feffect-v4">Effect v4 Guide</a>
              <a class="result__snippet">Structured concurrency and services in Effect v4.</a>
            </div>
            <div class="result">
              <a class="result__a" href="http://insecure.example.com/bad">Insecure Link</a>
            </div>
          </body></html>`;
        const parsedDdg = parseDuckDuckGoHtml(ddgHtml, 5);
        expect(parsedDdg).toHaveLength(1);
        expect(parsedDdg[0]?.url).toBe("https://docs.example.com/effect-v4");
        expect(parsedDdg[0]?.title).toBe("Effect v4 Guide");

        const longParagraph = "Paragraph content about distributed systems. ".repeat(160);
        const articleHtml = `
          <html>
            <head><title>Distributed Systems Note</title><script>alert("bad")</script></head>
            <body>
              <nav>Ignore nav links</nav>
              <article><p>${longParagraph}</p></article>
            </body>
          </html>`;
        const extracted = extractReadableArticleFromBody({
          url: new URL("https://docs.example.com/distributed"),
          contentType: "text/html",
          body: articleHtml,
        });
        expect(extracted).not.toBeNull();
        expect(extracted?.title).toBe("Distributed Systems Note");
        expect(extracted?.text).not.toContain("alert(");
        expect(extracted?.text).not.toContain("Ignore nav links");
        expect(extracted!.text.length).toBeLessThanOrEqual(WEB_RESEARCH_MAX_ARTICLE_CHARS);

        // 8. End-to-end PavraWebResearch service with mocked DNS + fetch (EN + ZH + offline null fallback)
        const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
          <rss version="2.0"><channel>
            <item>
              <title>AI Systems Update - Example News</title>
              <link>https://news.example.com/ai-systems</link>
              <pubDate>Sat, 26 Dec 2026 08:00:00 GMT</pubDate>
              <source>Example News</source>
              <description>Latest open-source AI runtime benchmarks.</description>
            </item>
          </channel></rss>`;
        const mockWebFetch: WebResearchFetchFn = async (input) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.startsWith("https://news.google.com/rss/search")) {
            return new Response(rssXml, {
              status: 200,
              headers: { "content-type": "application/rss+xml; charset=utf-8" },
            });
          }
          if (url.startsWith("https://html.duckduckgo.com/html/")) {
            return new Response(ddgHtml, {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          }
          if (url === "https://docs.example.com/effect-v4") {
            return new Response(articleHtml, {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          }
          throw new Error("Offline simulated error");
        };

        const searchAndRead = Effect.gen(function* () {
          const web = yield* PavraWebResearch;
          const enResults = yield* web.search("Effect v4 runtime", { limit: 4 });
          expect(enResults.length).toBeGreaterThanOrEqual(1);
          expect(enResults.some((r) => r.url === "https://docs.example.com/effect-v4")).toBe(true);

          const zhResults = yield* web.search("开源 AI 运行时", { limit: 4, mode: "news" });
          expect(zhResults.some((r) => r.url === "https://news.example.com/ai-systems")).toBe(true);

          const article = yield* web.fetchReadableArticle("https://docs.example.com/effect-v4");
          expect(article?.title).toBe("Distributed Systems Note");

          const offlineArticle = yield* web.fetchReadableArticle(
            "https://offline.example.com/down",
          );
          expect(offlineArticle).toBeNull();
        }).pipe(
          Effect.provide(pavraWebResearchLayer),
          Effect.provideService(WebResearchDnsLookup, publicDns),
          Effect.provideService(WebResearchFetch, mockWebFetch),
        );
        yield* searchAndRead;
      }),
  );

  it.effect(
    "2-Stage pulse:pick -> pulse:research Feed enforces verified URLs, synthesizes periodic LLM taste projection, keeps chat-<hash>.json v2.18.1-clean, degrades cleanly offline, and scrubs on Forget",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-p2b-feed-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));

          // Seed feed brief + active goal + accumulated taste feedback (triggers periodic LLM taste projection)
          yield* Effect.promise(() =>
            feedBriefFile(stateDir, launched, launched.threadId).write({
              version: 1,
              bindingId: launched.id,
              threadId: launched.threadId,
              text: "Focus on local AI runtimes and TypeScript tooling.",
              updatedAt: NOW_ISO,
              lastGeneratedAt: null,
              lastResult: null,
            }),
          );
          const tasteStore = feedTasteFile(stateDir, launched, launched.threadId);
          const baseTaste = defaultFeedTaste(launched.id, launched.threadId);
          expect(shouldSynthesizeTasteProjection(baseTaste, Date.parse(NOW_ISO))).toBe(false);
          const accumulatedTaste = {
            ...baseTaste,
            feedbackEventCount: 4,
            lovedIds: [taskKey("loved-1"), taskKey("loved-2")],
            ideaFeedback: [
              {
                itemId: taskKey("fb-1"),
                reason: "too_specific" as const,
                note: "Prefer practical local AI tooling",
                updatedAt: NOW_ISO,
              },
            ],
          };
          expect(shouldSynthesizeTasteProjection(accumulatedTaste, Date.parse(NOW_ISO))).toBe(true);
          yield* Effect.promise(() => tasteStore.write(accumulatedTaste));

          const wsStore = assistantWorkspaceStore(stateDir);
          const ws0 = yield* Effect.promise(() => wsStore.read(launched));
          const goalId = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            wsStore.write(launched, {
              ...ws0,
              revision: ws0.revision + 1,
              goals: [
                {
                  id: goalId,
                  title: "Ship Pavra Phase 2B",
                  detail: "Web-researched feed and executable ideas",
                  spaceId: null,
                  completed: false,
                  source: null,
                  updatedAt: NOW_ISO,
                },
              ],
            }),
          );

          const verifiedUrl = "https://docs.example.com/local-ai-runtime";
          const fabricatedUrl = "https://hallucinated.example.com/fake-post";
          let offlineMode = false;
          const runnerCalls: string[] = [];

          const fakeRunner = PavraBackgroundRunner.of({
            resolveModel: () => Effect.succeed(MODEL_SELECTION),
            cancelBinding: () => Effect.void,
            runToolLoop: () => Effect.succeed({ ok: false, reason: "model_unavailable" }),
            getBudgetSnapshot: () =>
              Effect.succeed({
                dateKey: "2026-12-26",
                bindingId: launched.id,
                objectives: [],
              } as never),
            runStructuredJson: <A>(input: {
              readonly objective: string;
              readonly prompt: string;
              readonly decodeOutput: (parsedJson: unknown) => Option.Option<A>;
            }) =>
              Effect.sync(() => {
                runnerCalls.push(input.objective);
                let payload: unknown;
                if (input.prompt.includes("editorial taste profile")) {
                  payload = {
                    summary:
                      "Prefers concrete engineering updates on local AI runtimes and TypeScript.",
                  };
                } else if (
                  input.objective === "feed_research" &&
                  input.prompt.includes("pulse:pick")
                ) {
                  payload = {
                    beats: [
                      {
                        kind: "web",
                        angle: "Local AI runtime benchmarks",
                        query: "local AI runtime benchmarks",
                        readerLink: "brief",
                      },
                      {
                        kind: "topic",
                        angle: "Sensitive query should be dropped",
                        query: "my diabetes diagnosis prescription",
                        readerLink: "topic",
                      },
                    ],
                  };
                } else if (input.objective === "feed_research") {
                  payload = {
                    items: [
                      {
                        title: "Local AI Runtime Cuts Latency 35%",
                        detail: "Verified benchmark shows quantized inference improvements.",
                        kicker: "Local AI",
                        emoji: "⚡",
                        category: "AI",
                        whyDidISeeThis: "Matches your brief on local AI runtimes.",
                        readerLink: "brief",
                        stakeType: "decide",
                        actBy: "2026-12-30T12:00:00.000Z",
                        sourceUrls: [verifiedUrl, fabricatedUrl],
                      },
                      {
                        title: "Purely Hallucinated Card",
                        detail: "This item only cites a fake URL and must be dropped.",
                        whyDidISeeThis: "Should never appear.",
                        readerLink: "topic",
                        stakeType: "inform",
                        sourceUrls: [fabricatedUrl],
                      },
                    ],
                  };
                } else if (input.objective === "ideas") {
                  payload = {
                    ideas: [
                      {
                        title: "Benchmark local runtime on Spark",
                        detail: "Run a quick side chat to measure latency across workloads.",
                        emoji: "🔬",
                        whyDidISeeThis: "Connects your local AI brief with Phase 2B.",
                        domain: "automation",
                        lane: "exploit",
                        scores: {
                          relevance: 9,
                          novelty: 7,
                          feasibility: 9,
                          value: 8.5,
                          composite: 8.6,
                        },
                        actionPlan: {
                          target: "side_chat",
                          title: "Benchmark Spark local runtime",
                          prompt: "Design a concise latency benchmark plan for Spark.",
                        },
                      },
                    ],
                  };
                } else {
                  return { ok: false as const, reason: "invalid_output" as const };
                }
                const decoded = input.decodeOutput(payload);
                if (Option.isNone(decoded)) {
                  return { ok: false as const, reason: "invalid_output" as const };
                }
                return {
                  ok: true as const,
                  value: decoded.value,
                  modelSelection: MODEL_SELECTION,
                  stepsUsed: 1,
                  toolCallsMade: 0,
                };
              }),
          });

          const fakeWebResearch = PavraWebResearch.of({
            search: (query) =>
              Effect.succeed(
                offlineMode
                  ? []
                  : [
                      {
                        title: `Verified Report: ${query}`,
                        url: verifiedUrl,
                        snippet: "Quantized runtime latency fell 35% on local hardware.",
                        publisher: "Docs Example",
                        publishedAt: NOW_ISO,
                      },
                    ],
              ),
            fetchReadableArticle: (url) =>
              Effect.succeed(
                offlineMode || url !== verifiedUrl
                  ? null
                  : {
                      url: verifiedUrl,
                      title: "Verified Report: Local AI Runtime",
                      text: "Detailed verified benchmark article showing 35% lower inference latency.",
                      publisher: "Docs Example",
                    },
              ),
          });

          const fallbackWriterCalls: number[] = [];
          const svcLayer = Layer.effect(
            PavraJournalService.PavraJournalService,
            PavraJournalService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: null,
                resolve: () => Effect.succeed(launched),
                resolvePersonalConversation: () =>
                  Effect.succeed({
                    binding: launched,
                    projectId: launched.projectId,
                    archived: false,
                  }),
                subscribeWorkspace: () =>
                  Stream.fromEffect(Effect.promise(() => wsStore.read(launched))).pipe(
                    Stream.map((ws) => ({
                      version: 1 as const,
                      revision: ws.revision,
                      mainThreadId: launched.threadId,
                      displayName: ws.displayName,
                      preferences: ws.preferences,
                      reactions: ws.reactions,
                      spaces: ws.spaces,
                      chats: ws.chats,
                      goals: ws.goals,
                      saved: ws.saved,
                    })),
                  ),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraTaskEngine, {
                subscribe: () => Stream.make([]),
              } as unknown as PavraTaskEngine["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getShellSnapshot: () =>
                  Effect.succeed({
                    threads: [
                      {
                        id: launched.threadId,
                        projectId: launched.projectId,
                        activeRunId: null,
                        archivedAt: null,
                        deletedAt: null,
                      },
                    ],
                    archivedThreads: [],
                  }),
                getThreadShell: (tid: ThreadId) =>
                  Effect.succeed(
                    tid === launched.threadId
                      ? {
                          id: launched.threadId,
                          projectId: launched.projectId,
                          activeRunId: null,
                          archivedAt: null,
                          deletedAt: null,
                        }
                      : null,
                  ),
                getTimelinePage: () => Effect.succeed({ items: [], hasMore: false }),
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () =>
                  Effect.sync(() => {
                    fallbackWriterCalls.push(1);
                    return [];
                  }),
              }),
            ),
            Layer.provide(Layer.succeed(PavraBackgroundRunner, fakeRunner)),
            Layer.provide(Layer.succeed(PavraWebResearch, fakeWebResearch)),
            Layer.provide(
              Layer.succeed(SecureRandom.SecureRandom, {
                uuidV4: () => Effect.sync(() => NodeCrypto.randomUUID()),
              } as unknown as SecureRandom.SecureRandom["Service"]),
            ),
          );

          yield* Effect.gen(function* () {
            const journal = yield* PavraJournalService.PavraJournalService;
            const snap0 = yield* Stream.runHead(journal.subscribe(launched.threadId));
            expect(snap0._tag).toBe("Some");
            if (snap0._tag !== "Some") return;

            // Trigger 2-stage Feed + Taste Projection + Scored Ideas via regenerateFeed + tick
            yield* journal.update({
              threadId: launched.threadId,
              revision: snap0.value.revision,
              change: { action: "regenerateFeed" },
            });
            yield* journal.tick;

            const snap1 = yield* Stream.runHead(journal.subscribe(launched.threadId));
            expect(snap1._tag).toBe("Some");
            if (snap1._tag !== "Some") return;

            // 1. Only verified card survived; purely fabricated card was dropped!
            const researchedCard = snap1.value.feed.find((f) =>
              f.title.includes("Local AI Runtime Cuts Latency"),
            );
            expect(researchedCard).toBeDefined();
            expect(snap1.value.feed.some((f) => f.title.includes("Purely Hallucinated"))).toBe(
              false,
            );
            expect(researchedCard?.stakeType).toBe("decide");
            expect(researchedCard?.readerLink).toBe("brief");
            expect(researchedCard?.actBy).toBe("2026-12-30T12:00:00.000Z");
            expect(researchedCard?.whyDidISeeThis).toContain("local AI runtimes");
            // Fabricated URL stripped; ONLY exact PavraWebResearch URL retained!
            expect(researchedCard?.sources).toEqual([
              {
                title: "Verified Report: Local AI Runtime",
                url: verifiedUrl,
                publisher: "Docs Example",
              },
            ]);

            // 2. Periodic LLM taste projection persisted in 0o600 feed-taste-*.json
            const savedTaste = yield* Effect.promise(() => tasteStore.read());
            expect(savedTaste.preferencesProjection?.summary).toContain("local AI runtimes");

            // 3. On-disk chat-<hash>.json stays strictly v2.18.1-compatible (no Phase 2B fields leaked on disk!)
            const onDiskConv = yield* Effect.promise(() =>
              conversationFile(stateDir, launched, launched.threadId).read(),
            );
            for (const diskItem of [...onDiskConv.feed, ...onDiskConv.ideas]) {
              expect(() => decodeBase2181ConversationItem(diskItem)).not.toThrow();
            }

            // 4. Scored Idea projected with domain, lane, scores, actionPlan from 0o600 sidecar
            const scoredIdea = snap1.value.ideas.find((i) =>
              i.title.includes("Benchmark local runtime on Spark"),
            );
            expect(scoredIdea).toBeDefined();
            expect(scoredIdea?.domain).toBe("automation");
            expect(scoredIdea?.lane).toBe("exploit");
            expect(scoredIdea?.scores?.composite).toBe(8.6);
            expect(scoredIdea?.actionPlan?.target).toBe("side_chat");
            const execFile = ideaExecutionsPaths(stateDir, launched.id).file;
            const execStat = yield* Effect.promise(() => NodeFSP.stat(execFile));
            expect(execStat.mode & 0o777).toBe(0o600);

            // 5. Forget sweep removes derived researched Feed card, feedEnrichment & preferencesProjection
            const plan = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir,
                binding: launched,
                threadId: launched.threadId,
                query: "local AI runtime",
                nowIso: NOW_ISO,
              }),
            );
            expect(plan.plan.targets.length).toBeGreaterThan(0);
            yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir,
                binding: launched,
                storedPlan: plan,
                targetIds: plan.plan.targets.map((t) => t.targetId),
                nowIso: NOW_ISO,
              }),
            );
            const tasteAfterForget = yield* Effect.promise(() => tasteStore.read());
            expect(tasteAfterForget.preferencesProjection).toBeUndefined();
            expect(
              (tasteAfterForget.feedEnrichment ?? []).some(
                (entry) => entry.itemId === researchedCard!.id,
              ),
            ).toBe(false);

            // 6. Offline fallback: when PavraWebResearch returns empty, regenerateFeed degrades cleanly without error
            offlineMode = true;
            // Clear cooldown via taste/brief timestamp back-date so regenerate can run again
            yield* Effect.promise(() =>
              feedBriefFile(stateDir, launched, launched.threadId).write({
                version: 1,
                bindingId: launched.id,
                threadId: launched.threadId,
                text: "Offline resilience check",
                updatedAt: "2026-12-25T00:00:00.000Z" as IsoDateTime,
                lastGeneratedAt: null,
                lastResult: null,
              }),
            );
            const snap2 = yield* Stream.runHead(journal.subscribe(launched.threadId));
            expect(snap2._tag).toBe("Some");
            if (snap2._tag !== "Some") return;
            yield* journal.update({
              threadId: launched.threadId,
              revision: snap2.value.revision,
              change: { action: "regenerateFeed" },
            });
            yield* journal.tick;
            expect(runnerCalls.length).toBeGreaterThanOrEqual(2);
          }).pipe(Effect.provide(svcLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Real Server-Side executeIdea (side_chat, goal, space): enforces per-idea idempotency, failure retry recovery, and rejects paused/forgotten ideas",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-p2b-exec-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));

          const ideaChatId = taskKey("idea-side-chat");
          const ideaGoalId = taskKey("idea-goal");
          const ideaSpaceId = taskKey("idea-space");
          const ideaRetryId = taskKey("idea-retry");

          const convStore = conversationFile(stateDir, launched, launched.threadId);
          const conv0 = yield* Effect.promise(() => convStore.read());
          yield* Effect.promise(() =>
            convStore.write({
              ...conv0,
              sequence: 1,
              ideas: [
                {
                  id: ideaChatId,
                  title: "Explore memory compaction",
                  detail: "Investigate long-session compaction wins.",
                  reason: "conversation",
                  source: { kind: "message", threadId: launched.threadId, messageId: "m1" },
                  updatedAt: NOW_ISO,
                },
                {
                  id: ideaGoalId,
                  title: "Track release readiness",
                  detail: "Keep Electron and Android checklists synced.",
                  reason: "decision",
                  source: { kind: "message", threadId: launched.threadId, messageId: "m2" },
                  updatedAt: NOW_ISO,
                },
                {
                  id: ideaSpaceId,
                  title: "Architecture notes space",
                  detail: "Living space for Pavra Phase 2 design docs.",
                  reason: "conversation",
                  source: { kind: "message", threadId: launched.threadId, messageId: "m3" },
                  updatedAt: NOW_ISO,
                },
                {
                  id: ideaRetryId,
                  title: "Flaky chat idea",
                  detail: "Fails once then succeeds on retry.",
                  reason: "conversation",
                  source: { kind: "message", threadId: launched.threadId, messageId: "m4" },
                  updatedAt: NOW_ISO,
                },
              ],
            }),
          );

          const execStore = ideaExecutionsStore(stateDir);
          yield* Effect.promise(() =>
            execStore.upsertMetadata(launched.id, [
              {
                itemId: ideaChatId,
                threadId: launched.threadId,
                domain: "research",
                lane: "explore",
                scores: { relevance: 8.5, novelty: 9, feasibility: 8, value: 8.5, composite: 8.5 },
                actionPlan: {
                  target: "side_chat",
                  title: "Explore memory compaction",
                  prompt: "Let us evaluate memory compaction heuristics.",
                },
                updatedAt: NOW_ISO,
              },
              {
                itemId: ideaGoalId,
                threadId: launched.threadId,
                domain: "projects",
                lane: "exploit",
                scores: { relevance: 9, novelty: 6, feasibility: 9.5, value: 9, composite: 8.4 },
                actionPlan: {
                  target: "goal",
                  title: "Track release readiness",
                  detail: "Keep Electron and Android release checks green.",
                },
                updatedAt: NOW_ISO,
              },
              {
                itemId: ideaSpaceId,
                threadId: launched.threadId,
                domain: "work",
                lane: "stretch",
                scores: { relevance: 8, novelty: 8.5, feasibility: 8, value: 8.8, composite: 8.3 },
                actionPlan: {
                  target: "space",
                  title: "Architecture notes space",
                  detail: "Living space for Pavra Phase 2 design docs.",
                  prompt: "Draft the initial Architecture Notes page outline.",
                },
                updatedAt: NOW_ISO,
              },
              {
                itemId: ideaRetryId,
                threadId: launched.threadId,
                domain: "learning",
                lane: "explore",
                scores: {
                  relevance: 7.5,
                  novelty: 8,
                  feasibility: 7.5,
                  value: 7.5,
                  composite: 7.6,
                },
                actionPlan: {
                  target: "side_chat",
                  title: "Flaky chat idea",
                  prompt: "Retry this side chat startup.",
                },
                updatedAt: NOW_ISO,
              },
            ]),
          );

          const wsStore = assistantWorkspaceStore(stateDir);
          const createdSideChats: Array<{
            readonly requestId: string;
            readonly title: string;
            readonly initialPrompt?: string;
          }> = [];
          const sentSpaceSeeds: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
          let failRetryOnce = true;

          const svcLayer = Layer.effect(
            PavraJournalService.PavraJournalService,
            PavraJournalService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: null,
                resolve: () => Effect.succeed(launched),
                resolvePersonalConversation: () =>
                  Effect.succeed({
                    binding: launched,
                    projectId: launched.projectId,
                    archived: false,
                  }),
                subscribeWorkspace: () =>
                  Stream.fromEffect(Effect.promise(() => wsStore.read(launched))).pipe(
                    Stream.map((ws) => ({
                      version: 1 as const,
                      revision: ws.revision,
                      mainThreadId: launched.threadId,
                      displayName: ws.displayName,
                      preferences: ws.preferences,
                      reactions: ws.reactions,
                      spaces: ws.spaces,
                      chats: ws.chats,
                      goals: ws.goals,
                      saved: ws.saved,
                    })),
                  ),
                createSideChatForHub: (input: {
                  readonly requestId: string;
                  readonly title: string;
                  readonly spaceId: string | null;
                  readonly initialPrompt?: string | undefined;
                }) =>
                  Effect.gen(function* () {
                    if (input.requestId === `idea-exec-${ideaRetryId}` && failRetryOnce) {
                      failRetryOnce = false;
                      return yield* Effect.fail({
                        _tag: "OrchestratorMcpFailure" as const,
                        code: "failed",
                        message: "Transient chat dispatch failure",
                      } as never);
                    }
                    createdSideChats.push({
                      requestId: input.requestId,
                      title: input.title,
                      ...(input.initialPrompt ? { initialPrompt: input.initialPrompt } : {}),
                    });
                    return {
                      threadId: sideChatThreadId(NodeCrypto.randomUUID()),
                      title: input.title,
                      spaceId: input.spaceId,
                      created: true,
                      dispatched: true,
                    };
                  }),
                updateWorkspace: (input: PavraWorkspaceUpdate) =>
                  Effect.promise(async () => {
                    const current = await wsStore.read(launched);
                    if (input.change.action === "goal" || input.change.action === "planGoal") {
                      const nextGoal = {
                        id: input.change.id,
                        ...(input.change.action === "planGoal" && input.change.parentId
                          ? { parentId: input.change.parentId }
                          : {}),
                        title: input.change.title,
                        detail: input.change.detail,
                        spaceId: input.change.spaceId,
                        completed: false,
                        source: null,
                        updatedAt: NOW_ISO,
                      };
                      await wsStore.write(launched, {
                        ...current,
                        revision: current.revision + 1,
                        goals: [nextGoal, ...current.goals],
                      });
                    } else if (input.change.action === "space") {
                      const nextSpace = {
                        id: input.change.id,
                        title: input.change.title,
                        projectId: input.change.projectId,
                        updatedAt: NOW_ISO,
                      };
                      await wsStore.write(launched, {
                        ...current,
                        revision: current.revision + 1,
                        spaces: [nextSpace, ...current.spaces],
                      });
                    } else if (input.change.action === "chat") {
                      const chatTid = input.change.threadId;
                      await wsStore.write(launched, {
                        ...current,
                        revision: current.revision + 1,
                        chats: [
                          {
                            threadId: chatTid,
                            title: input.change.title,
                            spaceId: input.change.spaceId,
                            archived: false,
                            updatedAt: NOW_ISO,
                          },
                          ...current.chats.filter((c) => c.threadId !== chatTid),
                        ],
                      });
                    } else if (input.change.action === "newChat") {
                      const newTid = sideChatThreadId(input.change.id);
                      await wsStore.write(launched, {
                        ...current,
                        revision: current.revision + 1,
                        chats: [
                          {
                            threadId: newTid,
                            title: input.change.title,
                            spaceId: input.change.spaceId,
                            archived: false,
                            updatedAt: NOW_ISO,
                          },
                          ...current.chats.filter((c) => c.threadId !== newTid),
                        ],
                      });
                    }
                  }),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraTaskEngine, {
                subscribe: () => Stream.make([]),
              } as unknown as PavraTaskEngine["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getShellSnapshot: () => Effect.succeed({ threads: [], archivedThreads: [] }),
                getThreadShell: () => Effect.succeed(null),
                getTimelinePage: () => Effect.succeed({ items: [], hasMore: false }),
                hasReceipt: () => Effect.succeed(false),
                sendToThread: (input: { readonly threadId: ThreadId; readonly text: string }) =>
                  Effect.sync(() => {
                    sentSpaceSeeds.push({ threadId: input.threadId, text: input.text });
                  }),
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () => Effect.succeed([]),
              }),
            ),
            Layer.provide(
              Layer.succeed(SecureRandom.SecureRandom, {
                uuidV4: () => Effect.sync(() => NodeCrypto.randomUUID()),
              } as unknown as SecureRandom.SecureRandom["Service"]),
            ),
          );

          yield* Effect.gen(function* () {
            const journal = yield* PavraJournalService.PavraJournalService;
            const snap0 = yield* Stream.runHead(journal.subscribe(launched.threadId));
            expect(snap0._tag).toBe("Some");
            if (snap0._tag !== "Some") return;

            // 1. Execute side_chat idea + verify deterministic requestId + idempotent second call
            yield* journal.update({
              threadId: launched.threadId,
              revision: snap0.value.revision,
              change: { action: "executeIdea", itemId: ideaChatId },
            });
            const snapChat1 = yield* Stream.runHead(journal.subscribe(launched.threadId));
            expect(snapChat1._tag).toBe("Some");
            if (snapChat1._tag !== "Some") return;
            const chatIdeaAfter1 = snapChat1.value.ideas.find((i) => i.id === ideaChatId);
            expect(chatIdeaAfter1?.buildStatus).toBe("ready");
            expect(chatIdeaAfter1?.resultRef?.kind).toBe("side_chat");
            expect(createdSideChats).toHaveLength(1);
            expect(createdSideChats[0]?.requestId).toBe(`idea-exec-${ideaChatId}`);

            // Repeat click -> strictly idempotent (zero duplicate side chats!)
            yield* journal.update({
              threadId: launched.threadId,
              revision: snapChat1.value.revision,
              change: { action: "executeIdea", itemId: ideaChatId },
            });
            expect(createdSideChats).toHaveLength(1);

            // 2. Execute goal idea + idempotency
            yield* journal.update({
              threadId: launched.threadId,
              revision: snapChat1.value.revision,
              change: { action: "executeIdea", itemId: ideaGoalId },
            });
            const wsAfterGoal = yield* Effect.promise(() => wsStore.read(launched));
            expect(wsAfterGoal.goals.some((g) => g.title === "Track release readiness")).toBe(true);
            const snapGoal = yield* Stream.runHead(journal.subscribe(launched.threadId));
            expect(snapGoal._tag).toBe("Some");
            if (snapGoal._tag !== "Some") return;
            const goalIdea = snapGoal.value.ideas.find((i) => i.id === ideaGoalId);
            expect(goalIdea?.buildStatus).toBe("ready");
            expect(goalIdea?.resultRef?.kind).toBe("goal");
            // Double-click goal idea -> still only 1 goal
            yield* journal.update({
              threadId: launched.threadId,
              revision: snapGoal.value.revision,
              change: { action: "executeIdea", itemId: ideaGoalId },
            });
            const wsAfterGoal2 = yield* Effect.promise(() => wsStore.read(launched));
            expect(
              wsAfterGoal2.goals.filter((g) => g.title === "Track release readiness"),
            ).toHaveLength(1);

            // 3. Execute space idea -> creates space + opens editor chat + seeds prompt
            yield* journal.update({
              threadId: launched.threadId,
              revision: snapGoal.value.revision,
              change: { action: "executeIdea", itemId: ideaSpaceId },
            });
            const snapSpace = yield* Stream.runHead(journal.subscribe(launched.threadId));
            expect(snapSpace._tag).toBe("Some");
            if (snapSpace._tag !== "Some") return;
            const spaceIdea = snapSpace.value.ideas.find((i) => i.id === ideaSpaceId);
            expect(spaceIdea?.buildStatus).toBe("ready");
            expect(spaceIdea?.resultRef?.kind).toBe("space");
            const spaceRef = spaceIdea?.resultRef;
            if (spaceRef?.kind === "space") {
              const wsSpace = (yield* Effect.promise(() => wsStore.read(launched))).spaces.find(
                (s) => s.id === spaceRef.spaceId,
              )!;
              expect(spaceRef.editorThreadId).toBe(sideChatThreadId(editorId(launched, wsSpace)));
              const savedPage = yield* Effect.promise(() =>
                pageFile(stateDir, launched, wsSpace).read(),
              );
              expect(savedPage.spaceId).toBe(spaceRef.spaceId);
            }
            expect(sentSpaceSeeds).toHaveLength(1);

            // 4. Failure + Retry recovery
            const failExit = yield* journal
              .update({
                threadId: launched.threadId,
                revision: snapSpace.value.revision,
                change: { action: "executeIdea", itemId: ideaRetryId },
              })
              .pipe(Effect.exit);
            expect(Exit.isFailure(failExit)).toBe(true);
            const snapFailed = yield* Stream.runHead(journal.subscribe(launched.threadId));
            expect(snapFailed._tag).toBe("Some");
            if (snapFailed._tag !== "Some") return;
            expect(snapFailed.value.ideas.find((i) => i.id === ideaRetryId)?.buildStatus).toBe(
              "failed",
            );
            // Retry succeeds
            yield* journal.update({
              threadId: launched.threadId,
              revision: snapFailed.value.revision,
              change: { action: "executeIdea", itemId: ideaRetryId },
            });
            const snapRecovered = yield* Stream.runHead(journal.subscribe(launched.threadId));
            expect(snapRecovered._tag).toBe("Some");
            if (snapRecovered._tag !== "Some") return;
            expect(snapRecovered.value.ideas.find((i) => i.id === ideaRetryId)?.buildStatus).toBe(
              "ready",
            );

            // 5. Paused memory rejects executeIdea
            const mStore = memoryVersionStore(stateDir);
            const manifest0 = yield* Effect.promise(() =>
              mStore.readManifestOrDefault(launched.id),
            );
            yield* Effect.promise(() => mStore.writeManifest({ ...manifest0, memoryPaused: true }));
            const pausedExit = yield* journal
              .update({
                threadId: launched.threadId,
                revision: snapRecovered.value.revision,
                change: { action: "executeIdea", itemId: ideaChatId },
              })
              .pipe(Effect.exit);
            expect(Exit.isFailure(pausedExit)).toBe(true);

            // Unpause and verify Forget exclusion rejects executing a forgotten idea
            yield* Effect.promise(() =>
              mStore.writeManifest({ ...manifest0, memoryPaused: false }),
            );
            const excl0 = yield* Effect.promise(() => mStore.readExclusions(launched.id));
            yield* Effect.promise(() =>
              mStore.writeExclusions({
                ...excl0,
                exclusions: [
                  makeExclusion({
                    scopeKey: `binding:${launched.id}`,
                    text: "Explore memory compaction",
                  }),
                ],
              }),
            );
            const forgottenExit = yield* journal
              .update({
                threadId: launched.threadId,
                revision: snapRecovered.value.revision,
                change: { action: "executeIdea", itemId: ideaChatId },
              })
              .pipe(Effect.exit);
            expect(Exit.isFailure(forgottenExit)).toBe(true);
          }).pipe(Effect.provide(svcLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "PavraGoalBookkeepingService: 6h schedule, member skip, pause/cancel abort without fallback writes, <= 8 goal batch cap, studyGoalNow, idempotent decideGoalSuggestion (side_chat/subgoal/propose_routine + dismiss dedupe), and Main + Side Forget scrubbing of goal-bookkeeping & idea-executions",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          expect(PavraGoalBookkeepingService.GOAL_BOOKKEEPING_INTERVAL_MS).toBe(6 * 60 * 60_000);

          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-p2b-goals-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));

          // Seed 10 active goals + 1 completed goal
          const wsStore = assistantWorkspaceStore(stateDir);
          const ws0 = yield* Effect.promise(() => wsStore.read(launched));
          const activeGoalIds = Array.from({ length: 10 }, () => NodeCrypto.randomUUID());
          const completedGoalId = NodeCrypto.randomUUID();
          const sideThread = sideChatThreadId(NodeCrypto.randomUUID());
          yield* Effect.promise(() =>
            wsStore.write(launched, {
              ...ws0,
              revision: 2,
              chats: [
                {
                  threadId: sideThread,
                  title: "Project Phoenix Side Chat",
                  spaceId: null,
                  archived: false,
                  updatedAt: NOW_ISO,
                },
              ],
              goals: [
                ...activeGoalIds.map((id, idx) => ({
                  id,
                  title: idx === 0 ? "Ship Pavra Bookkeeping" : `Active Goal ${idx + 1}`,
                  detail: idx === 0 ? "Automate periodic goal check-ins" : `Detail ${idx + 1}`,
                  spaceId: null,
                  completed: false,
                  source: null,
                  updatedAt: NOW_ISO,
                })),
                {
                  id: completedGoalId,
                  title: "Completed Goal Should Skip",
                  detail: "Already done",
                  spaceId: null,
                  completed: true,
                  source: null,
                  updatedAt: NOW_ISO,
                },
              ],
            }),
          );

          // 1. Member host skips runDue cleanly (zero LLM calls, zero writes)
          let memberLlmCalls = 0;
          const memberLayer = Layer.effect(
            PavraGoalBookkeepingService.PavraGoalBookkeepingService,
            PavraGoalBookkeepingService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
                secretsDir: stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: { role: "member", id: "b".repeat(64), name: "Mac" },
                resolve: () => Effect.succeed(launched),
                resolvePersonalConversation: () =>
                  Effect.succeed({
                    binding: launched,
                    projectId: launched.projectId,
                    archived: false,
                  }),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(
                PavraBackgroundRunner,
                PavraBackgroundRunner.of({
                  resolveModel: () => Effect.succeed(MODEL_SELECTION),
                  cancelBinding: () => Effect.void,
                  runStructuredJson: () => {
                    memberLlmCalls += 1;
                    return Effect.succeed({ ok: false, reason: "model_unavailable" });
                  },
                  runToolLoop: () => Effect.succeed({ ok: false, reason: "model_unavailable" }),
                  getBudgetSnapshot: () => Effect.succeed({} as never),
                }),
              ),
            ),
          );
          yield* Effect.gen(function* () {
            const svc = yield* PavraGoalBookkeepingService.PavraGoalBookkeepingService;
            yield* svc.runDue;
          }).pipe(Effect.provide(memberLayer));
          expect(memberLlmCalls).toBe(0);

          // 2. Coordinator host with registered Scheduler task
          const registeredJobs: string[] = [];
          let runnerBehavior: "normal" | "cancelled" | "unavailable" = "normal";
          let llmStudyCalls = 0;
          const createdSideChats: string[] = [];
          const proposedRoutines: Array<{
            readonly requestId: string;
            readonly spec: PavraRoutineSpec;
          }> = [];

          const coordLayer = Layer.effect(
            PavraGoalBookkeepingService.PavraGoalBookkeepingService,
            PavraGoalBookkeepingService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
                secretsDir: stateDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(Scheduler, {
                register: (name: string) =>
                  Effect.sync(() => {
                    registeredJobs.push(name);
                  }),
              } as unknown as Scheduler["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: { role: "coordinator", id: "a".repeat(64), name: "Spark", members: [] },
                resolve: () => Effect.succeed(launched),
                resolvePersonalConversation: () =>
                  Effect.succeed({
                    binding: launched,
                    projectId: launched.projectId,
                    archived: false,
                  }),
                createSideChatForHub: (input: {
                  readonly requestId: string;
                  readonly title: string;
                  readonly spaceId: string | null;
                  readonly initialPrompt?: string | undefined;
                }) =>
                  Effect.sync(() => {
                    createdSideChats.push(input.requestId);
                    return {
                      threadId: sideChatThreadId(NodeCrypto.randomUUID()),
                      title: input.title,
                      spaceId: input.spaceId,
                      created: true,
                      dispatched: true,
                    };
                  }),
                updateWorkspace: (input: PavraWorkspaceUpdate) =>
                  Effect.promise(async () => {
                    const current = await wsStore.read(launched);
                    if (input.change.action === "planGoal" || input.change.action === "goal") {
                      await wsStore.write(launched, {
                        ...current,
                        revision: current.revision + 1,
                        goals: [
                          {
                            id: input.change.id,
                            ...(input.change.action === "planGoal" && input.change.parentId
                              ? { parentId: input.change.parentId }
                              : {}),
                            title: input.change.title,
                            detail: input.change.detail,
                            spaceId: input.change.spaceId,
                            completed: false,
                            source: null,
                            updatedAt: NOW_ISO,
                          },
                          ...current.goals,
                        ],
                      });
                    }
                  }),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraRoutines, {
                subscribe: () => Stream.empty,
                update: () =>
                  Effect.fail(new OrchestrationDispatchCommandError({ message: "unused" })),
                propose: (_tid, input) =>
                  Effect.sync(() => {
                    const existing = proposedRoutines.find((p) => p.requestId === input.requestId);
                    const proposalId = taskKey("proposal", input.requestId);
                    if (!existing) {
                      proposedRoutines.push({ requestId: input.requestId, spec: input });
                    }
                    return {
                      id: proposalId,
                      machineId: input.machineId,
                      machineName: "Spark",
                      text: input.text,
                      schedule: input.schedule,
                      ...(input.goalId ? { goalId: input.goalId } : {}),
                      ...(input.reportMode ? { reportMode: input.reportMode } : {}),
                      createdAt: NOW_ISO,
                    } as PavraRoutineProposal;
                  }),
              }),
            ),
            Layer.provide(
              Layer.succeed(
                PavraBackgroundRunner,
                PavraBackgroundRunner.of({
                  resolveModel: () => Effect.succeed(MODEL_SELECTION),
                  cancelBinding: () => Effect.void,
                  runToolLoop: () => Effect.succeed({ ok: false, reason: "model_unavailable" }),
                  getBudgetSnapshot: () => Effect.succeed({} as never),
                  runStructuredJson: <A>(input: {
                    readonly decodeOutput: (parsedJson: unknown) => Option.Option<A>;
                  }) =>
                    Effect.sync(() => {
                      llmStudyCalls += 1;
                      if (runnerBehavior === "cancelled") {
                        return { ok: false as const, reason: "cancelled" as const };
                      }
                      if (runnerBehavior === "unavailable") {
                        return { ok: false as const, reason: "model_unavailable" as const };
                      }
                      const payload = {
                        briefingSummary:
                          "Steady progress on Pavra Bookkeeping with 3 clear next steps.",
                        updateSummary: "Reviewed subgoals and linked routines.",
                        updateEvidence: "0 failed tasks, 0 active blockers.",
                        suggestions: [
                          {
                            title: "Brainstorm bookkeeping prompts",
                            reason: "Start a focused side chat to refine prompt quality.",
                            actionKind: "start_side_chat",
                            chatTitle: "Bookkeeping prompt tuning",
                            initialPrompt: "Help me refine the goal bookkeeping prompt.",
                          },
                          {
                            title: "Add verification milestone",
                            reason: "Track Chromium UI tests as a concrete subgoal.",
                            actionKind: "add_subgoal",
                            subgoalTitle: "Verify Goal Detail UI in Chromium",
                            subgoalDetail: "Cover Accept, Dismiss, and Study now.",
                          },
                          {
                            title: "Daily health routine check",
                            reason: "Propose a daily routine awaiting your explicit approval.",
                            actionKind: "propose_routine",
                            text: "Check goal bookkeeping health metrics on Spark",
                            repeat: "daily",
                            reportMode: "failures_only",
                          },
                        ],
                      };
                      const decoded = input.decodeOutput(payload);
                      if (Option.isNone(decoded)) {
                        return { ok: false as const, reason: "invalid_output" as const };
                      }
                      return {
                        ok: true as const,
                        value: decoded.value,
                        modelSelection: MODEL_SELECTION,
                        stepsUsed: 1,
                        toolCallsMade: 0,
                      };
                    }),
                }),
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const svc = yield* PavraGoalBookkeepingService.PavraGoalBookkeepingService;
            expect(registeredJobs).toContain("pavra.goals-bookkeeping");

            // A. Pause mid-run / cancelled MUST abort cleanly WITHOUT writing deterministic fallback!
            runnerBehavior = "cancelled";
            const cancelledExit = yield* svc
              .studyGoalNow(launched.threadId, activeGoalIds[0]!)
              .pipe(Effect.exit);
            expect(Exit.isFailure(cancelledExit)).toBe(true);
            const afterCancelled = yield* Effect.promise(() =>
              goalBookkeepingStore(stateDir).read(launched.id),
            );
            expect(afterCancelled.entries).toHaveLength(0);

            // B. Scheduled pass (runDue) bounds batch to <= 8 active goals & skips completed goal
            runnerBehavior = "normal";
            llmStudyCalls = 0;
            yield* svc.runDue;
            const afterBatch = yield* Effect.promise(() =>
              goalBookkeepingStore(stateDir).read(launched.id),
            );
            expect(afterBatch.entries).toHaveLength(8);
            expect(afterBatch.entries.some((e) => e.goalId === completedGoalId)).toBe(false);
            expect(llmStudyCalls).toBe(8);

            // Verify 0o600 permissions on goal-bookkeeping/<bindingId>.json
            const bkFile = goalBookkeepingPaths(stateDir, launched.id).file;
            const bkStat = yield* Effect.promise(() => NodeFSP.stat(bkFile));
            expect(bkStat.mode & 0o777).toBe(0o600);

            // C. Decide suggestions: Accept all 3 action kinds + verify idempotency!
            const firstEntry = afterBatch.entries.find((e) => e.goalId === activeGoalIds[0]!)!;
            expect(firstEntry.suggestions).toHaveLength(3);
            const sChat = firstEntry.suggestions.find((s) => s.actionKind === "start_side_chat")!;
            const sSub = firstEntry.suggestions.find((s) => s.actionKind === "add_subgoal")!;
            const sRoutine = firstEntry.suggestions.find(
              (s) => s.actionKind === "propose_routine",
            )!;

            // Accept start_side_chat + double-accept idempotency
            const resChat1 = yield* svc.decideGoalSuggestion({
              threadId: launched.threadId,
              goalId: activeGoalIds[0]!,
              suggestionId: sChat.suggestionId,
              decision: "accept",
            });
            expect(resChat1.threadId).toBeTruthy();
            expect(createdSideChats).toHaveLength(1);
            const resChat2 = yield* svc.decideGoalSuggestion({
              threadId: launched.threadId,
              goalId: activeGoalIds[0]!,
              suggestionId: sChat.suggestionId,
              decision: "accept",
            });
            expect(resChat2.threadId).toBe(resChat1.threadId);
            expect(createdSideChats).toHaveLength(1);

            // Accept add_subgoal + double-accept idempotency
            const resSub1 = yield* svc.decideGoalSuggestion({
              threadId: launched.threadId,
              goalId: activeGoalIds[0]!,
              suggestionId: sSub.suggestionId,
              decision: "accept",
            });
            expect(resSub1.goalId).toBeTruthy();
            const wsAfterSub = yield* Effect.promise(() => wsStore.read(launched));
            expect(
              wsAfterSub.goals.some(
                (g) => g.id === resSub1.goalId && g.parentId === activeGoalIds[0]!,
              ),
            ).toBe(true);
            const resSub2 = yield* svc.decideGoalSuggestion({
              threadId: launched.threadId,
              goalId: activeGoalIds[0]!,
              suggestionId: sSub.suggestionId,
              decision: "accept",
            });
            expect(resSub2.goalId).toBe(resSub1.goalId);

            // Accept propose_routine -> creates PENDING proposal linked to goalId (NEVER self-authorizes!)
            const resRoutine1 = yield* svc.decideGoalSuggestion({
              threadId: launched.threadId,
              goalId: activeGoalIds[0]!,
              suggestionId: sRoutine.suggestionId,
              decision: "accept",
            });
            expect(resRoutine1.proposalId).toBeTruthy();
            expect(proposedRoutines).toHaveLength(1);
            expect(proposedRoutines[0]?.spec.goalId).toBe(activeGoalIds[0]!);
            const resRoutine2 = yield* svc.decideGoalSuggestion({
              threadId: launched.threadId,
              goalId: activeGoalIds[0]!,
              suggestionId: sRoutine.suggestionId,
              decision: "accept",
            });
            expect(resRoutine2.proposalId).toBe(resRoutine1.proposalId);
            expect(proposedRoutines).toHaveLength(1);

            // D. Dismiss suggestion & verify future studyGoalNow does NOT re-suggest the dismissed fingerprint!
            const secondEntry = afterBatch.entries.find((e) => e.goalId === activeGoalIds[1]!)!;
            const dismissTarget = secondEntry.suggestions.find(
              (s) => s.actionKind === "start_side_chat",
            )!;
            yield* svc.decideGoalSuggestion({
              threadId: launched.threadId,
              goalId: activeGoalIds[1]!,
              suggestionId: dismissTarget.suggestionId,
              decision: "dismiss",
            });
            const reStudied = yield* svc.studyGoalNow(launched.threadId, activeGoalIds[1]!);
            expect(
              reStudied.suggestions.some(
                (s) => s.fingerprint === dismissTarget.fingerprint && s.status === "pending",
              ),
            ).toBe(false);

            // E. Deterministic fallback when model is unavailable
            runnerBehavior = "unavailable";
            const fallbackEntry = yield* svc.studyGoalNow(launched.threadId, activeGoalIds[8]!);
            expect(fallbackEntry.briefingSummary.length).toBeGreaterThan(0);

            // F. Forget Integration (BOTH Main AND Side scope!) scrubs goal-bookkeeping & idea-executions!
            const bkStore = goalBookkeepingStore(stateDir);
            const exStore = ideaExecutionsStore(stateDir);
            const secretMainPhrase = "Project Cobalt Confidential Milestone";
            const secretSidePhrase = "Project Phoenix Side Secret";

            yield* Effect.promise(() =>
              bkStore.upsertEntry(launched.id, {
                goalId: activeGoalIds[2]!,
                briefingSummary: `Tracking ${secretMainPhrase} closely.`,
                lastStudiedAt: NOW_ISO,
                usedModel: true,
                updates: [{ at: NOW_ISO, summary: `Milestone: ${secretMainPhrase}` }],
                suggestions: [],
              }),
            );
            yield* Effect.promise(() =>
              bkStore.upsertEntry(launched.id, {
                goalId: activeGoalIds[3]!,
                briefingSummary: `Notes from ${secretSidePhrase}.`,
                lastStudiedAt: NOW_ISO,
                usedModel: true,
                updates: [{ at: NOW_ISO, summary: `Side note: ${secretSidePhrase}` }],
                suggestions: [],
              }),
            );
            yield* Effect.promise(() =>
              exStore.upsertMetadata(launched.id, [
                {
                  itemId: taskKey("forget-main-idea"),
                  threadId: launched.threadId,
                  actionPlan: {
                    target: "side_chat",
                    title: secretMainPhrase,
                    prompt: `Discuss ${secretMainPhrase}`,
                  },
                  updatedAt: NOW_ISO,
                },
                {
                  itemId: taskKey("forget-side-idea"),
                  threadId: sideThread,
                  actionPlan: {
                    target: "side_chat",
                    title: secretSidePhrase,
                    prompt: `Discuss ${secretSidePhrase}`,
                  },
                  updatedAt: NOW_ISO,
                },
              ]),
            );

            // Seed a private note in main + side chat so buildForgetPlan has concrete targets to sweep
            const mainConv = conversationFile(stateDir, launched, launched.threadId);
            const mc0 = yield* Effect.promise(() => mainConv.read());
            yield* Effect.promise(() =>
              mainConv.write({
                ...mc0,
                sequence: mc0.sequence + 1,
                notes: [
                  {
                    id: taskKey("note-main-secret"),
                    summary: secretMainPhrase,
                    updatedAt: NOW_ISO,
                    source: { kind: "message", threadId: launched.threadId, messageId: "mm1" },
                  },
                ],
              }),
            );
            const sideConv = conversationFile(stateDir, launched, sideThread);
            const sc0 = yield* Effect.promise(() => sideConv.read());
            yield* Effect.promise(() =>
              sideConv.write({
                ...sc0,
                sequence: sc0.sequence + 1,
                notes: [
                  {
                    id: taskKey("note-side-secret"),
                    summary: secretSidePhrase,
                    updatedAt: NOW_ISO,
                    source: { kind: "message", threadId: sideThread, messageId: "sm1" },
                  },
                ],
              }),
            );

            // Main-scope Forget sweep scrubs secretMainPhrase from BOTH goal-bookkeeping & idea-executions
            const mainPlan = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir,
                binding: launched,
                threadId: launched.threadId,
                query: secretMainPhrase,
                nowIso: NOW_ISO,
              }),
            );
            yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir,
                binding: launched,
                storedPlan: mainPlan,
                targetIds: mainPlan.plan.targets.map((t) => t.targetId),
                nowIso: NOW_ISO,
              }),
            );
            const bkAfterMainForget = yield* Effect.promise(() => bkStore.read(launched.id));
            const exAfterMainForget = yield* Effect.promise(() => exStore.read(launched.id));
            expect(JSON.stringify(bkAfterMainForget)).not.toContain(secretMainPhrase);
            expect(JSON.stringify(exAfterMainForget)).not.toContain(secretMainPhrase);

            // Side-scope Forget sweep ALSO scrubs secretSidePhrase from BOTH goal-bookkeeping & idea-executions!
            const sidePlan = yield* Effect.promise(() =>
              buildForgetPlan({
                stateDir,
                binding: launched,
                threadId: sideThread,
                query: secretSidePhrase,
                nowIso: NOW_ISO,
              }),
            );
            yield* Effect.promise(() =>
              executeForgetSweep({
                stateDir,
                binding: launched,
                storedPlan: sidePlan,
                targetIds: sidePlan.plan.targets.map((t) => t.targetId),
                nowIso: NOW_ISO,
              }),
            );
            const bkAfterSideForget = yield* Effect.promise(() => bkStore.read(launched.id));
            const exAfterSideForget = yield* Effect.promise(() => exStore.read(launched.id));
            expect(JSON.stringify(bkAfterSideForget)).not.toContain(secretSidePhrase);
            expect(JSON.stringify(exAfterSideForget)).not.toContain(secretSidePhrase);
          }).pipe(Effect.provide(coordLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
