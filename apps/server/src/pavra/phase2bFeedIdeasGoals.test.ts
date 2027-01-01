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
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Agent as UndiciAgent } from "undici";
import * as ServerConfig from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { Scheduler } from "../scheduling/Scheduler.ts";
import { assistantHome } from "./assistantHome.ts";
import { assistantWorkspaceStore, sideChatThreadId } from "./assistantWorkspace.ts";
import { chatPinStore } from "./chatPinStore.ts";
import { feedBriefFile } from "./feedBriefStore.ts";
import { runTwoStageFeedResearch, shouldSynthesizeTasteProjection } from "./feedResearch.ts";
import { defaultFeedTaste, feedTasteFile } from "./feedTasteStore.ts";
import { goalBookkeepingPaths, goalBookkeepingStore } from "./goalBookkeepingStore.ts";
import { goalMetaStore } from "./goalMetaStore.ts";
import {
  ideaExecutionsPaths,
  ideaExecutionsStore,
  STALE_IDEA_EXECUTION_IN_PROGRESS_MS,
} from "./ideaExecutionsStore.ts";
import { appendDigests, appendInstructionDigests, type Exchange } from "./journalDigest.ts";
import { conversationFile, editorId, pageFile } from "./journalStore.ts";
import * as JournalWriter from "./JournalWriter.ts";
import { buildForgetPlan, executeForgetSweep } from "./memoryForget.ts";
import {
  fingerprintMemoryContent,
  fingerprintSourceHandle,
  textMatchesExclusionLookup,
} from "./memoryRedaction.ts";
import { buildExclusionLookup, memoryStatePaths, memoryVersionStore } from "./memoryVersioning.ts";
import { proactiveEditionsStore } from "./proactiveEditions.ts";
import { routineGoalLinksStore, routineReportModeStore, routinesStore } from "./routinesStore.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import { PavraBackgroundRunner } from "./PavraBackgroundRunner.ts";
import * as PavraGoalBookkeepingService from "./PavraGoalBookkeepingService.ts";
import * as PavraJournalService from "./PavraJournalService.ts";
import { PavraRoutines } from "./PavraRoutines.ts";
import { PavraTaskEngine } from "./PavraTaskEngine.ts";
import {
  buildBilingualGoogleNewsUrl,
  createPinnedDnsLookup,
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
  verifyPublicUrl,
  WEB_RESEARCH_MAX_ARTICLE_CHARS,
  WEB_RESEARCH_MAX_BODY_BYTES,
  WEB_RESEARCH_MAX_REDIRECTS,
  WEB_RESEARCH_TIMEOUT_MS,
  WebResearchDnsLookup,
  WebResearchFetch,
  WebResearchPinnedFetch,
  type DnsAddressRecord,
  type WebResearchFetchFn,
  type WebResearchPinnedFetchFn,
} from "./pavraWebResearch.ts";
import { taskKey, taskLedger } from "./taskLedger.ts";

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
            verifyPublicUrl: (url) =>
              Effect.succeed({
                url: new URL(url),
                addresses: [{ address: "93.184.216.34", family: 4 }],
              }),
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

  it.effect(
    "Round 2 (P0 SSRF DNS Pinning + Single-Label Hostnames + feedResearch URL verification + P1 safeTitle/CJK body scrubbing)",
    () =>
      Effect.gen(function* () {
        // 1. Reject single-label hostnames (with or without trailing dot)
        expect(parseValidatedHttpsUrl("https://intranet/admin")).toBeNull();
        expect(parseValidatedHttpsUrl("https://intranet./admin")).toBeNull();
        expect(parseValidatedHttpsUrl("https://metadata/computeMetadata")).toBeNull();
        expect(parseValidatedHttpsUrl("https://bad..example.com/")).toBeNull();

        // 2. verifyPublicUrl returns verified addresses & createPinnedDnsLookup serves ONLY pinned IPs
        const verified = yield* verifyPublicUrl("https://docs.example.com/a", async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
        ]);
        expect(verified.addresses).toEqual([
          { address: "93.184.216.34", family: 4 },
          { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
        ]);

        const pinnedLookup = createPinnedDnsLookup([{ address: "93.184.216.34", family: 4 }]);
        const v4Res = yield* Effect.promise(
          () =>
            new Promise<{
              err: NodeJS.ErrnoException | null;
              addr?: unknown;
              fam?: number | undefined;
            }>((resolve) =>
              pinnedLookup("evil.example.com", { family: 4 }, (err, addr, fam) =>
                resolve({ err, addr, fam }),
              ),
            ),
        );
        expect(v4Res.err).toBeNull();
        expect(v4Res.addr).toBe("93.184.216.34");
        expect(v4Res.fam).toBe(4);
        const v6Res = yield* Effect.promise(
          () =>
            new Promise<{ err: NodeJS.ErrnoException | null }>((resolve) =>
              pinnedLookup("evil.example.com", { family: 6 }, (err) => resolve({ err })),
            ),
        );
        expect(v6Res.err?.code).toBe("ENOTFOUND");

        // 3. Production safeHttpsFetch (WebResearchFetch UNSET!) pins every hop via UndiciAgent,
        // closes every per-hop dispatcher in finally, re-pins across redirects, and NEVER triggers
        // a second DNS lookup for the same hop (defeating double-DNS TOCTOU rebinding).
        const dnsCounts = new Map<string, number>();
        const rebindingDns = async (host: string): Promise<readonly DnsAddressRecord[]> => {
          const count = (dnsCounts.get(host) ?? 0) + 1;
          dnsCounts.set(host, count);
          // On a hypothetical second lookup for the same hop, return private 127.0.0.1!
          if (count > 1) return [{ address: "127.0.0.1", family: 4 }];
          return host === "hop2.example.com"
            ? [{ address: "1.1.1.1", family: 4 }]
            : [{ address: "93.184.216.34", family: 4 }];
        };
        const seenDispatchers: UndiciAgent[] = [];
        const pinnedSpyFetch: WebResearchPinnedFetchFn = async (url, init) => {
          expect(init.dispatcher).toBeInstanceOf(UndiciAgent);
          seenDispatchers.push(init.dispatcher as UndiciAgent);
          if (url === "https://hop1.example.com/start") {
            return new Response(null, {
              status: 302,
              headers: { location: "https://hop2.example.com/final" },
            });
          }
          return new Response("pinned ok", {
            status: 200,
            headers: { "content-type": "text/plain" },
          });
        };
        const fetchedPinned = yield* safeHttpsFetch("https://hop1.example.com/start").pipe(
          Effect.provideService(WebResearchDnsLookup, rebindingDns),
          Effect.provideService(WebResearchPinnedFetch, pinnedSpyFetch),
        );
        expect(fetchedPinned.url.href).toBe("https://hop2.example.com/final");
        expect(fetchedPinned.body).toBe("pinned ok");
        expect(dnsCounts.get("hop1.example.com")).toBe(1);
        expect(dnsCounts.get("hop2.example.com")).toBe(1);
        expect(seenDispatchers).toHaveLength(2);
        // Every per-hop UndiciAgent MUST be closed in finally!
        for (const agent of seenDispatchers) {
          expect(agent.closed).toBe(true);
        }

        // 4. Shared CJK sliding-window & token-span exclusion matching
        const bindingId = NodeCrypto.randomUUID();
        const cjkLookup = buildExclusionLookup(
          {
            version: 1,
            bindingId,
            exclusions: [
              makeExclusion({ scopeKey: `binding:${bindingId}`, text: "量子机密项目" }),
              makeExclusion({ scopeKey: `binding:${bindingId}`, text: "Project Obsidian" }),
            ],
          },
          ThreadId.make("pavra-assistant-main"),
        );
        expect(textMatchesExclusionLookup("2027年量子机密项目最新进展", cjkLookup)).toBe(true);
        expect(textMatchesExclusionLookup("Update on Project Obsidian, Q4", cjkLookup)).toBe(true);
        expect(textMatchesExclusionLookup("开源大模型推理优化指南", cjkLookup)).toBe(false);
        expect(sanitizeOutboundSearchQuery("2027年量子机密项目最新进展", cjkLookup)).toBeNull();

        // 5. feedResearch: NEVER inserts SSRF/DNS-failed hits (both fetched & unfetched 3rd hit!),
        // NEVER leaks raw hit.title secrets/medical/excluded, and strips secrets/CJK/medical from body!
        const stage2Prompts: string[] = [];
        const runner = {
          runStructuredJson: (input: {
            readonly prompt: string;
            readonly decodeOutput: (v: unknown) => Option.Option<unknown>;
          }) =>
            Effect.sync(() => {
              if (input.prompt.includes("pulse:pick")) {
                const decoded = input.decodeOutput({
                  beats: [
                    {
                      kind: "web",
                      angle: "Open source AI runtime",
                      query: "open source AI runtime",
                      readerLink: "brief",
                    },
                  ],
                });
                return {
                  ok: true as const,
                  value: Option.getOrThrow(decoded),
                  modelSelection: MODEL_SELECTION,
                  stepsUsed: 1,
                  toolCallsMade: 0,
                };
              }
              stage2Prompts.push(input.prompt);
              const decoded = input.decodeOutput({
                items: [
                  {
                    title: "Safe Public Runtime Report",
                    detail: "Public benchmark notes.",
                    whyDidISeeThis: "Matches your brief.",
                    readerLink: "brief",
                    stakeType: "inform",
                    sourceUrls: [
                      "https://ssrf-redirect.example.com/a",
                      "https://cjk-excluded.example.com/b",
                      "https://medical.example.com/c",
                      "https://secret-title.example.com/d",
                      "https://third-unfetched-ssrf.example.com/f",
                      "https://safe-good.example.com/g",
                    ],
                  },
                  {
                    title: "Blocked Secret No-Publisher Card",
                    detail: "Should be dropped because its only source was dropped.",
                    whyDidISeeThis: "Matches your brief.",
                    readerLink: "brief",
                    stakeType: "inform",
                    sourceUrls: ["https://secret-no-pub.example.com/e"],
                  },
                ],
              });
              return {
                ok: true as const,
                value: Option.getOrThrow(decoded),
                modelSelection: MODEL_SELECTION,
                stepsUsed: 1,
                toolCallsMade: 0,
              };
            }),
        } as unknown as PavraBackgroundRunner["Service"];

        const verifiedUrlsChecked: string[] = [];
        const webResearch = PavraWebResearch.of({
          search: () =>
            Effect.succeed([
              // Hit 0 (fetched): fails SSRF redirect -> MUST NOT enter verifiedSourceByUrl
              {
                title: "Redirect SSRF Hit",
                url: "https://ssrf-redirect.example.com/a",
                snippet: "Safe snippet",
                publisher: "Evil Pub",
              },
              // Hit 1 (fetched): CJK excluded title -> SKIPPED completely
              {
                title: "2027年量子机密项目最新进展",
                url: "https://cjk-excluded.example.com/b",
                snippet: "Safe snippet",
                publisher: "News Pub",
              },
              // Hit 2 (unfetched 3rd+): medical title -> SKIPPED completely
              {
                title: "my diabetes diagnosis and blood pressure medication",
                url: "https://medical.example.com/c",
                snippet: "Medical snippet",
                publisher: "Med Pub",
              },
              // Hit 3 (unfetched): secret token in title + safe publisher -> falls back to publisher ONLY!
              {
                title: "Token sk-ant-api03-1234567890abcdef leaked",
                url: "https://secret-title.example.com/d",
                snippet:
                  "Public notes. 2027年量子机密项目泄露. my diabetes diagnosis. sk-live-secret123456789012345.",
                publisher: "Clean Docs",
              },
              // Hit 4 (unfetched): secret token in title + unsafe publisher -> DROPPED completely!
              {
                title: "Token sk-ant-api03-9999999999abcdef leaked",
                url: "https://secret-no-pub.example.com/e",
                snippet: "Snippet",
                publisher: "量子机密项目出版社",
              },
              // Hit 5 (unfetched): fails verifyPublicUrl (private IP) -> DROPPED completely!
              {
                title: "Unfetched Private DNS Hit",
                url: "https://third-unfetched-ssrf.example.com/f",
                snippet: "Internal info",
                publisher: "Corp Pub",
              },
              // Hit 6 (unfetched): clean public hit -> KEPT!
              {
                title: "Clean Public Runtime Release",
                url: "https://safe-good.example.com/g",
                snippet: "Benchmarks improved by 20%.",
                publisher: "Runtime Weekly",
              },
            ]),
          fetchReadableArticle: () => Effect.succeed(null),
          fetchReadableArticleDetailed: (url) => {
            if (url === "https://ssrf-redirect.example.com/a") {
              return Effect.succeed({ kind: "blocked", reason: "ssrf-blocked" } as const);
            }
            return Effect.succeed({ kind: "unavailable", reason: "empty" } as const);
          },
          verifyPublicUrl: (url) => {
            verifiedUrlsChecked.push(url);
            if (url === "https://third-unfetched-ssrf.example.com/f") {
              return Effect.fail(new (class extends Error {})() as never);
            }
            return Effect.succeed({
              url: new URL(url),
              addresses: [{ address: "93.184.216.34", family: 4 }],
            });
          },
        });

        const res = yield* runTwoStageFeedResearch({
          runner,
          webResearch,
          bindingId,
          projectId: "proj-1" as never,
          mainThreadId: ThreadId.make("pavra-assistant-main"),
          threadId: ThreadId.make("pavra-assistant-main"),
          feedBriefText: "Open source AI runtime news",
          activeGoalTitles: [],
          tasteSummary: null,
          enabledTopics: [],
          tasteThemes: [],
          priorHeadlines: [],
          originatingMessages: [],
          exclusions: cjkLookup,
          nowIso: NOW_ISO,
          manual: true,
          isPaused: Effect.succeed(false),
        });
        expect(res.kind).toBe("ok");
        if (res.kind === "ok") {
          const keptSources = res.enrichments[0]?.sources ?? [];
          const keptUrls = keptSources.map((s) => s.url);
          expect(keptUrls).toEqual([
            "https://secret-title.example.com/d",
            "https://safe-good.example.com/g",
          ]);
          // Secret-bearing title NEVER leaked; fell back strictly to sanitized publisher!
          const secretFallbackSource = keptSources.find(
            (s) => s.url === "https://secret-title.example.com/d",
          );
          expect(secretFallbackSource?.title).toBe("Clean Docs");
          expect(JSON.stringify(res)).not.toContain("sk-ant-");
          expect(JSON.stringify(res)).not.toContain("量子机密项目");
          expect(JSON.stringify(res)).not.toContain("diabetes");
        }
        // Unfetched 3rd+ hit WAS explicitly verified!
        expect(verifiedUrlsChecked).toContain("https://third-unfetched-ssrf.example.com/f");
        // Stage 2 prompt MUST NOT contain secrets, forgotten CJK clauses, or medical disclosures!
        expect(stage2Prompts).toHaveLength(1);
        expect(stage2Prompts[0]).not.toContain("sk-ant-");
        expect(stage2Prompts[0]).not.toContain("sk-live-");
        expect(stage2Prompts[0]).not.toContain("量子机密项目");
        expect(stage2Prompts[0]).not.toContain("diabetes");
        expect(stage2Prompts[0]).not.toContain("ssrf-redirect.example.com");
        expect(stage2Prompts[0]).not.toContain("third-unfetched-ssrf.example.com");
      }),
  );

  it.effect(
    "Round 2 (P1 #2 Side-Chat executeIdea rejection, P1 #5.3 Provenance/CJK/Mid-Flight Forget, P1 #6 Fiber Interrupt/Die & Stale TTL, P2 #10 Space openEditor/sendToThread failure + idempotent retry, P3.3 activateIdea guard)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r2-exec-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));
          const sideChatId = NodeCrypto.randomUUID();
          const sideThread = sideChatThreadId(sideChatId);
          const wsStore = assistantWorkspaceStore(stateDir);
          const ws0 = yield* Effect.promise(() => wsStore.read(launched));
          yield* Effect.promise(() =>
            wsStore.write(launched, {
              ...ws0,
              revision: ws0.revision + 1,
              chats: [
                {
                  threadId: sideThread,
                  title: "Side Chat",
                  spaceId: null,
                  archived: false,
                  updatedAt: NOW_ISO,
                },
              ],
            }),
          );

          const exStore = ideaExecutionsStore(stateDir);

          // 1. Stale in_progress TTL recovery in ideaExecutionsStore
          const staleItemId = taskKey("stale-idea-item");
          const freshBegin = yield* Effect.promise(() =>
            exStore.tryBeginExecution(launched.id, {
              itemId: staleItemId,
              threadId: launched.threadId,
              target: "side_chat",
              planTitle: "Stale Plan",
              nowIso: NOW_ISO,
              nowMs: Date.parse(NOW_ISO),
            }),
          );
          expect(freshBegin.status).toBe("started");
          // Within TTL (< 3 min) -> already_in_progress
          const withinTtl = yield* Effect.promise(() =>
            exStore.tryBeginExecution(launched.id, {
              itemId: staleItemId,
              threadId: launched.threadId,
              target: "side_chat",
              planTitle: "Stale Plan",
              nowIso: "2026-12-26T10:01:00.000Z" as IsoDateTime,
              nowMs: Date.parse(NOW_ISO) + 60_000,
            }),
          );
          expect(withinTtl.status).toBe("already_in_progress");
          // Past TTL (>= 3 min) -> safely recovers & restarts!
          const pastTtl = yield* Effect.promise(() =>
            exStore.tryBeginExecution(launched.id, {
              itemId: staleItemId,
              threadId: launched.threadId,
              target: "side_chat",
              planTitle: "Stale Plan",
              nowIso: "2026-12-26T10:04:00.000Z" as IsoDateTime,
              nowMs: Date.parse(NOW_ISO) + STALE_IDEA_EXECUTION_IN_PROGRESS_MS + 1_000,
            }),
          );
          expect(pastTtl.status).toBe("started");

          // Prepare journal items for integration tests
          const itemProv = taskKey("r2-idea-prov");
          const itemCjk = taskKey("r2-idea-cjk");
          const itemInterrupt = taskKey("r2-idea-interrupt");
          const itemDie = taskKey("r2-idea-die");
          const itemSpace = taskKey("r2-idea-space");
          const itemRemovedMidFlight = taskKey("r2-idea-removed-mid");
          const itemSide = taskKey("r2-idea-side");

          const mainConvFile = conversationFile(stateDir, launched, launched.threadId);
          const mc = yield* Effect.promise(() => mainConvFile.read());
          yield* Effect.promise(() =>
            mainConvFile.write({
              ...mc,
              sequence: mc.sequence + 1,
              ideas: [
                {
                  id: itemProv,
                  title: "Normal Title Derived From Forgotten Msg",
                  detail: "Benign text.",
                  updatedAt: NOW_ISO,
                  reason: "followUp",
                  source: {
                    kind: "message",
                    threadId: launched.threadId,
                    messageId: "pavra-edition:x",
                  },
                },
                {
                  id: itemCjk,
                  title: "2027年量子机密项目方案",
                  detail: "执行计划",
                  updatedAt: NOW_ISO,
                  reason: "followUp",
                  source: { kind: "message", threadId: launched.threadId, messageId: "m-cjk" },
                },
                {
                  id: itemInterrupt,
                  title: "Interruptible Side Chat Idea",
                  detail: "Will be interrupted mid-flight.",
                  updatedAt: NOW_ISO,
                  reason: "followUp",
                  source: { kind: "message", threadId: launched.threadId, messageId: "m-int" },
                },
                {
                  id: itemDie,
                  title: "Defect Side Chat Idea",
                  detail: "Will throw a defect mid-flight.",
                  updatedAt: NOW_ISO,
                  reason: "followUp",
                  source: { kind: "message", threadId: launched.threadId, messageId: "m-die" },
                },
                {
                  id: itemSpace,
                  title: "Space Execution Reliability Test",
                  detail: "Open editor and seed prompt reliably.",
                  updatedAt: NOW_ISO,
                  reason: "followUp",
                  source: { kind: "message", threadId: launched.threadId, messageId: "m-sp" },
                },
                {
                  id: itemRemovedMidFlight,
                  title: "Removed Mid Flight Idea",
                  detail: "Removed while side effect runs.",
                  updatedAt: NOW_ISO,
                  reason: "followUp",
                  source: { kind: "message", threadId: launched.threadId, messageId: "m-rm" },
                },
              ],
            }),
          );
          const sideConvFile = conversationFile(stateDir, launched, sideThread);
          const sc = yield* Effect.promise(() => sideConvFile.read());
          yield* Effect.promise(() =>
            sideConvFile.write({
              ...sc,
              sequence: sc.sequence + 1,
              ideas: [
                {
                  id: itemSide,
                  title: "Side Idea",
                  detail: "Should never execute from side chat.",
                  updatedAt: NOW_ISO,
                  reason: "followUp",
                  source: { kind: "message", threadId: sideThread, messageId: "sm-1" },
                },
              ],
            }),
          );

          // Record provenance link for itemProv & exclusions for itemProv + itemCjk
          const tasteFile = feedTasteFile(stateDir, launched, launched.threadId);
          yield* Effect.promise(() =>
            tasteFile.write({
              ...defaultFeedTaste(launched.id, launched.threadId),
              editorialProvenance: [
                {
                  itemId: itemProv,
                  kind: "idea",
                  requestMessageId: "req-forgotten-msg",
                  answerMessageId: "ans-1",
                },
              ],
            }),
          );
          const vStore = memoryVersionStore(stateDir);
          yield* Effect.promise(() =>
            vStore.writeExclusions({
              version: 1,
              bindingId: launched.id,
              exclusions: [
                {
                  id: NodeCrypto.randomUUID(),
                  scopeKey: `binding:${launched.id}`,
                  sourceHandleHash: fingerprintSourceHandle(
                    `message:${launched.threadId}:req-forgotten-msg`,
                  ),
                  normalizedV2: true as const,
                  createdAt: NOW_ISO,
                },
                makeExclusion({ scopeKey: `binding:${launched.id}`, text: "量子机密项目" }),
              ],
            }),
          );
          yield* Effect.promise(() =>
            exStore.upsertMetadata(launched.id, [
              {
                itemId: itemSpace,
                threadId: launched.threadId,
                actionPlan: {
                  target: "space",
                  title: "Space Execution Reliability Test",
                  prompt: "Seed space plan prompt",
                },
                updatedAt: NOW_ISO,
              },
            ]),
          );

          const gateStarted = yield* Deferred.make<void>();
          const gateRelease = yield* Deferred.make<void>();
          let failNextOpenEditor = true;
          let failNextSendToThread = true;
          let sentSeedCount = 0;
          const receipts = new Set<string>();
          let createdSpaceCount = 0;
          let createdEditorCount = 0;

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
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: launched,
                    projectId: launched.projectId,
                    archived: false,
                    threadId: tid,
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
                      saved: ws.saved,
                      goals: ws.goals,
                    })),
                  ),
                createSideChatForHub: (input: {
                  readonly requestId: string;
                  readonly title: string;
                }) => {
                  if (input.requestId === `idea-exec-${itemInterrupt}`) {
                    return Deferred.succeed(gateStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(gateRelease)),
                      Effect.as({ threadId: sideChatThreadId(NodeCrypto.randomUUID()) }),
                    );
                  }
                  if (input.requestId === `idea-exec-${itemDie}`) {
                    return Effect.die(new Error("Simulated unexpected crash defect"));
                  }
                  if (input.requestId === `idea-exec-${itemRemovedMidFlight}`) {
                    // Simulate idea being deleted from conversation while side effect executes
                    return Effect.promise(async () => {
                      const cur = await mainConvFile.read();
                      await mainConvFile.write({
                        ...cur,
                        sequence: cur.sequence + 1,
                        ideas: cur.ideas.filter((r) => r.id !== itemRemovedMidFlight),
                        ignored: [itemRemovedMidFlight, ...cur.ignored],
                      });
                    }).pipe(Effect.as({ threadId: sideChatThreadId(NodeCrypto.randomUUID()) }));
                  }
                  return Effect.succeed({ threadId: sideChatThreadId(NodeCrypto.randomUUID()) });
                },
                updateWorkspace: (req: PavraWorkspaceUpdate) =>
                  Effect.gen(function* () {
                    const ws = yield* Effect.promise(() => wsStore.read(launched));
                    if (req.change.action === "space") {
                      createdSpaceCount += 1;
                      const ch = req.change;
                      yield* Effect.promise(() =>
                        wsStore.write(launched, {
                          ...ws,
                          revision: ws.revision + 1,
                          spaces: [
                            ...ws.spaces,
                            {
                              id: ch.id,
                              title: ch.title,
                              projectId: ch.projectId,
                              generation: 0,
                              updatedAt: NOW_ISO,
                            },
                          ],
                        }),
                      );
                    } else if (req.change.action === "newChat") {
                      if (failNextOpenEditor) {
                        failNextOpenEditor = false;
                        return yield* new OrchestrationDispatchCommandError({
                          message: "Transient openEditor failure",
                        });
                      }
                      createdEditorCount += 1;
                      const ch = req.change;
                      const eid = ch.id ?? NodeCrypto.randomUUID();
                      yield* Effect.promise(() =>
                        wsStore.write(launched, {
                          ...ws,
                          revision: ws.revision + 1,
                          chats: [
                            ...ws.chats,
                            {
                              threadId: sideChatThreadId(eid),
                              title: ch.title,
                              spaceId: ch.spaceId,
                              archived: false,
                              updatedAt: NOW_ISO,
                            },
                          ],
                        }),
                      );
                    }
                  }),
                commitPage: () => Effect.succeed(true),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraTaskEngine, {
                subscribe: () => Stream.make([]),
              } as unknown as PavraTaskEngine["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getTimelinePage: () => Effect.succeed({ items: [], hasMore: false }),
                listThreadShells: () => Effect.succeed([]),
                getThreadShell: () => Effect.succeed(null),
                hasReceipt: (cmdId: string) => Effect.succeed(receipts.has(cmdId)),
                sendToThread: (cmd: { readonly commandId: string }) => {
                  if (failNextSendToThread) {
                    failNextSendToThread = false;
                    return Effect.fail(
                      new OrchestrationDispatchCommandError({
                        message: "Transient sendToThread failure",
                      }),
                    );
                  }
                  sentSeedCount += 1;
                  receipts.add(cmd.commandId);
                  return Effect.void;
                },
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () => Effect.succeed(null),
              }),
            ),
            Layer.provide(
              Layer.succeed(SecureRandom.SecureRandom, {
                uuidV4: () => Effect.sync(() => NodeCrypto.randomUUID()),
              } as unknown as SecureRandom.SecureRandom["Service"]),
            ),
          );

          yield* Effect.gen(function* () {
            const svc = yield* PavraJournalService.PavraJournalService;
            const getRev = (tid: ThreadId) =>
              Stream.runHead(svc.subscribe(tid)).pipe(
                Effect.map((o) => Option.getOrThrow(o).revision),
              );

            // A. P1 #2: Side chat CANNOT execute ideas (Main-Chat-only!)
            const sideRev = yield* getRev(sideThread);
            const sideExecExit = yield* svc
              .update({
                threadId: sideThread,
                revision: sideRev,
                change: { action: "executeIdea", itemId: itemSide },
              })
              .pipe(Effect.exit);
            expect(Exit.isFailure(sideExecExit)).toBe(true);

            // B. P1 #5.3: Provenance handle exclusion blocks executeIdea even with benign card text!
            const rev0 = yield* getRev(launched.threadId);
            const provExit = yield* svc
              .update({
                threadId: launched.threadId,
                revision: rev0,
                change: { action: "executeIdea", itemId: itemProv },
              })
              .pipe(Effect.exit);
            expect(Exit.isFailure(provExit)).toBe(true);

            // C. P1 #5.1 + #5.3: CJK substring exclusion blocks executeIdea!
            const cjkExit = yield* svc
              .update({
                threadId: launched.threadId,
                revision: rev0,
                change: { action: "executeIdea", itemId: itemCjk },
              })
              .pipe(Effect.exit);
            expect(Exit.isFailure(cjkExit)).toBe(true);

            // D. P1 #6: Fiber interruption during Phase 2 transitions `in_progress` -> `failed` (never wedged!)
            const fiber = yield* svc
              .update({
                threadId: launched.threadId,
                revision: rev0,
                change: { action: "executeIdea", itemId: itemInterrupt },
              })
              .pipe(Effect.forkChild);
            yield* Deferred.await(gateStarted);
            yield* Fiber.interrupt(fiber);
            const afterInt = yield* Effect.promise(() => exStore.read(launched.id));
            const intEntry = afterInt.entries.find((e) => e.itemId === itemInterrupt);
            expect(intEntry?.buildStatus).toBe("failed");

            // E. P1 #6: Defect (Effect.die) during Phase 2 transitions `in_progress` -> `failed`!
            const revAfterInt = yield* getRev(launched.threadId);
            const dieExit = yield* svc
              .update({
                threadId: launched.threadId,
                revision: revAfterInt,
                change: { action: "executeIdea", itemId: itemDie },
              })
              .pipe(Effect.exit);
            expect(Exit.isFailure(dieExit)).toBe(true);
            const afterDie = yield* Effect.promise(() => exStore.read(launched.id));
            expect(afterDie.entries.find((e) => e.itemId === itemDie)?.buildStatus).toBe("failed");

            // F. P2 #10: Space executeIdea fails on openEditor error -> failed; retry fails on sendToThread -> failed;
            // final retry succeeds idempotently with 1 Space, 1 Editor, 1 Seed message!
            const revSp1 = yield* getRev(launched.threadId);
            const spFail1 = yield* svc
              .update({
                threadId: launched.threadId,
                revision: revSp1,
                change: { action: "executeIdea", itemId: itemSpace, target: "space" },
              })
              .pipe(Effect.exit);
            expect(Exit.isFailure(spFail1)).toBe(true);
            expect(
              (yield* Effect.promise(() => exStore.read(launched.id))).entries.find(
                (e) => e.itemId === itemSpace,
              )?.buildStatus,
            ).toBe("failed");

            const revSp2 = yield* getRev(launched.threadId);
            const spFail2 = yield* svc
              .update({
                threadId: launched.threadId,
                revision: revSp2,
                change: { action: "executeIdea", itemId: itemSpace, target: "space" },
              })
              .pipe(Effect.exit);
            expect(Exit.isFailure(spFail2)).toBe(true);
            expect(
              (yield* Effect.promise(() => exStore.read(launched.id))).entries.find(
                (e) => e.itemId === itemSpace,
              )?.buildStatus,
            ).toBe("failed");

            const revSp3 = yield* getRev(launched.threadId);
            yield* svc.update({
              threadId: launched.threadId,
              revision: revSp3,
              change: { action: "executeIdea", itemId: itemSpace, target: "space" },
            });
            const afterSp3 = yield* Effect.promise(() => exStore.read(launched.id));
            const spEntry = afterSp3.entries.find((e) => e.itemId === itemSpace);
            expect(spEntry?.buildStatus).toBe("ready");
            expect(spEntry?.resultRef?.kind).toBe("space");
            expect(createdSpaceCount).toBe(1);
            expect(createdEditorCount).toBe(1);
            expect(sentSeedCount).toBe(1);

            // G. P3.3: If idea is removed/forgotten mid-flight, do NOT add it to activatedIdeas!
            const revRm = yield* getRev(launched.threadId);
            yield* svc.update({
              threadId: launched.threadId,
              revision: revRm,
              change: { action: "executeIdea", itemId: itemRemovedMidFlight },
            });
            const tasteAfterRm = yield* Effect.promise(() => tasteFile.read());
            expect(tasteAfterRm.activatedIdeas.some((a) => a.itemId === itemRemovedMidFlight)).toBe(
              false,
            );
          }).pipe(Effect.provide(svcLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Round 2 (P1 #2/#3/#5.2 Goal Bookkeeping origin-aware Forget, P2 #7 9th suggestion after 8 dismissals, P2 #8 corrupt goal-meta fail-closed + paused/archived rejection, P2 #9 concurrent accept+dismiss race, P3.1/P3.2/P3.5/P3.6)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r2-goals-" });
          const secretsDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r2-sec-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));
          const sideChatId = NodeCrypto.randomUUID();
          const sideThread = sideChatThreadId(sideChatId);
          const archivedSideId = NodeCrypto.randomUUID();
          const archivedSideThread = sideChatThreadId(archivedSideId);
          const deletedSideId = NodeCrypto.randomUUID();
          const deletedSideThread = sideChatThreadId(deletedSideId);
          const coordId = taskKey("coord-r2");

          const goalActive = NodeCrypto.randomUUID();
          const goalPaused = NodeCrypto.randomUUID();
          const goalSideOrigin = NodeCrypto.randomUUID();
          const goalArchivedOrigin = NodeCrypto.randomUUID();

          const wsStore = assistantWorkspaceStore(stateDir);
          const ws0 = yield* Effect.promise(() => wsStore.read(launched));
          yield* Effect.promise(() =>
            wsStore.write(launched, {
              ...ws0,
              revision: ws0.revision + 1,
              chats: [
                {
                  threadId: sideThread,
                  title: "Active Side",
                  spaceId: null,
                  archived: false,
                  updatedAt: NOW_ISO,
                },
                {
                  threadId: archivedSideThread,
                  title: "Archived Side",
                  spaceId: null,
                  archived: true,
                  updatedAt: NOW_ISO,
                },
              ],
              goals: [
                {
                  id: goalActive,
                  title: "Ship Runtime Release",
                  detail: "Coordinate tests and benchmarks.",
                  spaceId: null,
                  completed: false,
                  source: null,
                  updatedAt: NOW_ISO,
                },
                {
                  id: goalPaused,
                  title: "Paused Research Track",
                  detail: "Currently paused by user.",
                  spaceId: null,
                  completed: false,
                  source: null,
                  updatedAt: NOW_ISO,
                },
                {
                  id: goalSideOrigin,
                  title: "Side Tracked Goal",
                  detail: "Side topic 量子机密项目 details.",
                  spaceId: null,
                  completed: false,
                  source: { kind: "message", threadId: sideThread, messageId: "sm-origin-1" },
                  updatedAt: NOW_ISO,
                },
                {
                  id: goalArchivedOrigin,
                  title: "Archived Side Goal",
                  detail: "Came from an archived side chat.",
                  spaceId: null,
                  completed: false,
                  source: { kind: "message", threadId: archivedSideThread, messageId: "am-1" },
                  updatedAt: NOW_ISO,
                },
              ],
            }),
          );
          yield* Effect.promise(() =>
            chatPinStore(stateDir).markDeleted(launched.id, deletedSideThread),
          );
          yield* Effect.promise(() =>
            goalMetaStore(stateDir).upsert(launched.id, goalPaused, {
              origin: "user_goal",
              status: "paused",
            }),
          );

          // Seed claims: 1 clean main claim, 1 side-forgotten claim, 1 archived-side claim, 1 deleted-side claim
          const vStore = memoryVersionStore(stateDir);
          yield* Effect.promise(() =>
            vStore.writeClaims({
              version: 1,
              bindingId: launched.id,
              claims: [
                {
                  claimId: NodeCrypto.randomUUID(),
                  kind: "fact",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Ship Runtime Release targets 35% lower latency.",
                  evidenceHandles: [
                    {
                      sourceKind: "message",
                      threadId: launched.threadId,
                      messageId: "m-good",
                      observedAt: NOW_ISO,
                    },
                  ],
                  status: "active",
                  createdAt: NOW_ISO,
                  updatedAt: NOW_ISO,
                },
                {
                  claimId: NodeCrypto.randomUUID(),
                  kind: "fact",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Ship Runtime Release secret side note forgotten in side.",
                  evidenceHandles: [
                    {
                      sourceKind: "message",
                      threadId: sideThread,
                      messageId: "m-side-forgotten",
                      observedAt: NOW_ISO,
                    },
                  ],
                  status: "active",
                  createdAt: NOW_ISO,
                  updatedAt: NOW_ISO,
                },
                {
                  claimId: NodeCrypto.randomUUID(),
                  kind: "fact",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Ship Runtime Release note from archived side chat.",
                  evidenceHandles: [
                    {
                      sourceKind: "message",
                      threadId: archivedSideThread,
                      messageId: "m-arch",
                      observedAt: NOW_ISO,
                    },
                  ],
                  status: "active",
                  createdAt: NOW_ISO,
                  updatedAt: NOW_ISO,
                },
                {
                  claimId: NodeCrypto.randomUUID(),
                  kind: "fact",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Ship Runtime Release note from deleted side chat.",
                  evidenceHandles: [
                    {
                      sourceKind: "message",
                      threadId: deletedSideThread,
                      messageId: "m-del",
                      observedAt: NOW_ISO,
                    },
                  ],
                  status: "active",
                  createdAt: NOW_ISO,
                  updatedAt: NOW_ISO,
                },
              ],
            }),
          );

          // Side-scoped Forget exclusion on sideThread (message handle + CJK phrase)
          yield* Effect.promise(() =>
            vStore.writeExclusions({
              version: 1,
              bindingId: launched.id,
              exclusions: [
                {
                  id: NodeCrypto.randomUUID(),
                  scopeKey: `thread:${sideThread}`,
                  sourceHandleHash: fingerprintSourceHandle(
                    `message:${sideThread}:m-side-forgotten`,
                  ),
                  normalizedV2: true as const,
                  createdAt: NOW_ISO,
                },
                makeExclusion({ scopeKey: `thread:${sideThread}`, text: "量子机密项目" }),
              ],
            }),
          );

          // P3.5: Seed a linked routine AND corrupt `reportModes` sidecar — linked routine MUST still appear!
          const routineId = NodeCrypto.randomUUID();
          yield* Effect.promise(() =>
            routinesStore(stateDir).write(launched, {
              version: 1,
              bindingId: launched.id,
              revisions: {},
              proposals: [],
              receipts: [],
              routines: [
                {
                  id: routineId,
                  threadId: launched.threadId,
                  machineId: coordId,
                  machineName: "Spark",
                  text: "Check runtime release metrics",
                  schedule: { startAt: NOW_ISO, timeZone: "UTC", repeat: "daily" },
                  paused: false,
                  nextAt: NOW_ISO,
                  runs: [],
                },
              ],
            }),
          );
          yield* Effect.promise(() =>
            routineGoalLinksStore(stateDir).write(launched, {
              version: 1,
              bindingId: launched.id,
              routines: [{ threadId: launched.threadId, id: routineId, goalId: goalActive }],
              proposals: [],
            }),
          );
          // Corrupt reportModes file on disk!
          const reportModeFile = `${stateDir}/pavra/routines/${launched.id}.report-mode.json`;
          yield* Effect.promise(() =>
            NodeFSP.mkdir(`${stateDir}/pavra/routines`, { recursive: true }).then(() =>
              NodeFSP.writeFile(reportModeFile, "{not-valid-json", "utf8"),
            ),
          );
          // Sanity check reportModes is actually corrupt
          const corruptReportCheck = yield* Effect.promise(() =>
            routineReportModeStore(stateDir)
              .read(launched)
              .then(
                () => "ok" as const,
                () => "corrupt" as const,
              ),
          );
          expect(corruptReportCheck).toBe("corrupt");

          // P2 #7: 8 dismissed suggestions + 8 accepted suggestions NEVER starve a 9th new pending suggestion!
          const bkStore = goalBookkeepingStore(stateDir);
          const mkSugg = (idx: number) => ({
            suggestionId: taskKey(`sugg-starve-${idx}`),
            title: `Suggestion #${idx}`,
            reason: `Reason #${idx}`,
            actionKind: "add_subgoal" as const,
            payload: { actionKind: "add_subgoal" as const, subgoalTitle: `Subgoal #${idx}` },
            status: "pending" as const,
            fingerprint: taskKey(`fp-starve-${idx}`),
            createdAt: NOW_ISO,
          });
          for (let i = 1; i <= 8; i += 1) {
            const s = mkSugg(i);
            yield* Effect.promise(() =>
              bkStore.upsertEntry(launched.id, {
                goalId: goalActive,
                briefingSummary: "Tracking",
                lastStudiedAt: NOW_ISO,
                usedModel: true,
                updates: [],
                suggestions: [s],
              }),
            );
            yield* Effect.promise(() =>
              bkStore.markSuggestionDismissed(launched.id, goalActive, s.suggestionId, NOW_ISO),
            );
          }
          const ninth = mkSugg(9);
          const afterNinth = yield* Effect.promise(() =>
            bkStore.upsertEntry(launched.id, {
              goalId: goalActive,
              briefingSummary: "Tracking 9th",
              lastStudiedAt: NOW_ISO,
              usedModel: true,
              updates: [],
              suggestions: [ninth],
            }),
          );
          expect(
            afterNinth.suggestions.some(
              (s) => s.suggestionId === ninth.suggestionId && s.status === "pending",
            ),
          ).toBe(true);
          expect(afterNinth.suggestions.some((s) => s.status === "dismissed")).toBe(false);

          // P2 #9 store-level guard: markSuggestionAccepted refuses to overwrite a dismissed suggestion!
          yield* Effect.promise(() =>
            bkStore.markSuggestionDismissed(launched.id, goalActive, ninth.suggestionId, NOW_ISO),
          );
          const overwriteRes = yield* Effect.promise(() =>
            bkStore.markSuggestionAccepted(
              launched.id,
              goalActive,
              ninth.suggestionId,
              { kind: "subgoal", goalId: NodeCrypto.randomUUID() },
              NOW_ISO,
            ),
          );
          expect(overwriteRes.status).toBe("already_dismissed");

          // Reset goalActive entry before service tests
          yield* Effect.promise(() => bkStore.removeGoal(launched.id, goalActive));

          const observedGoalPrompts: string[] = [];
          const acceptStarted = yield* Deferred.make<void>();
          const acceptRelease = yield* Deferred.make<void>();
          const createdSideCallers: ThreadId[] = [];
          const recordedStartAts: string[] = [];
          let holdNextSideChat = false;

          const coordLayer = Layer.effect(
            PavraGoalBookkeepingService.PavraGoalBookkeepingService,
            PavraGoalBookkeepingService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
                secretsDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: {
                  role: "coordinator",
                  id: coordId,
                  name: "Spark",
                  members: [],
                  createdAt: NOW_ISO,
                },
                resolve: () => Effect.succeed(launched),
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: launched,
                    projectId: launched.projectId,
                    archived: false,
                    threadId: tid,
                  }),
                createSideChatForHub: (req: { readonly callerThreadId: ThreadId }) => {
                  createdSideCallers.push(req.callerThreadId);
                  if (holdNextSideChat) {
                    holdNextSideChat = false;
                    return Deferred.succeed(acceptStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(acceptRelease)),
                      Effect.as({ threadId: sideChatThreadId(NodeCrypto.randomUUID()) }),
                    );
                  }
                  return Effect.succeed({ threadId: sideChatThreadId(NodeCrypto.randomUUID()) });
                },
                updateWorkspace: () => Effect.void,
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraBackgroundRunner, {
                runStructuredJson: (input: {
                  readonly prompt: string;
                  readonly decodeOutput: (v: unknown) => Option.Option<unknown>;
                }) =>
                  Effect.sync(() => {
                    observedGoalPrompts.push(input.prompt);
                    const decoded = input.decodeOutput({
                      briefingSummary: "On track with linked routine.",
                      suggestions: [
                        {
                          title: "Discuss release checklist",
                          reason: "Align rollout steps",
                          actionKind: "start_side_chat",
                          chatTitle: "Release checklist",
                          initialPrompt: "Review release checklist",
                        },
                        {
                          title: "Daily metrics check",
                          reason: "Monitor metrics daily",
                          actionKind: "propose_routine",
                          text: "Check runtime metrics",
                          repeat: "daily",
                        },
                      ],
                    });
                    return {
                      ok: true as const,
                      value: Option.getOrThrow(decoded),
                      modelSelection: MODEL_SELECTION,
                      stepsUsed: 1,
                      toolCallsMade: 0,
                    };
                  }),
              } as unknown as PavraBackgroundRunner["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraRoutines, {
                propose: (
                  _tid: ThreadId,
                  spec: PavraRoutineSpec & { readonly requestId: string },
                ) => {
                  recordedStartAts.push(spec.schedule.startAt);
                  return Effect.succeed({
                    id: taskKey("proposal-r2", spec.requestId),
                    machineId: spec.machineId,
                    machineName: "Spark",
                    text: spec.text,
                    schedule: spec.schedule,
                    createdAt: NOW_ISO,
                    ...(spec.goalId !== undefined ? { goalId: spec.goalId } : {}),
                  } satisfies PavraRoutineProposal);
                },
              } as unknown as PavraRoutines["Service"]),
            ),
          );

          yield* Effect.gen(function* () {
            const svc = yield* PavraGoalBookkeepingService.PavraGoalBookkeepingService;

            // 1. P1 #3.1 + P3.5: studyGoalNow filters out side-forgotten, archived-side, and deleted-side claims
            //    while KEEPING linked routines even when reportModes sidecar is corrupt!
            const studied = yield* svc.studyGoalNow(launched.threadId, goalActive);
            expect(observedGoalPrompts).toHaveLength(1);
            expect(observedGoalPrompts[0]).toContain("35% lower latency");
            expect(observedGoalPrompts[0]).not.toContain("secret side note forgotten in side");
            expect(observedGoalPrompts[0]).not.toContain("archived side chat");
            expect(observedGoalPrompts[0]).not.toContain("deleted side chat");
            expect(observedGoalPrompts[0]).toContain("Check runtime release metrics");

            // 2. P1 #3.1: Origin-excluded side goal (CJK in detail) & archived-side origin goal are rejected!
            const sideOriginExit = yield* svc
              .studyGoalNow(launched.threadId, goalSideOrigin)
              .pipe(Effect.exit);
            expect(Exit.isFailure(sideOriginExit)).toBe(true);
            const archOriginExit = yield* svc
              .studyGoalNow(launched.threadId, goalArchivedOrigin)
              .pipe(Effect.exit);
            expect(Exit.isFailure(archOriginExit)).toBe(true);

            // 3. P2 #8: studyGoalNow rejects paused goal!
            const pausedExit = yield* svc
              .studyGoalNow(launched.threadId, goalPaused)
              .pipe(Effect.exit);
            expect(Exit.isFailure(pausedExit)).toBe(true);

            // 4. P1 #2: Side-chat caller CANNOT accept `start_side_chat` suggestion (never impersonates Main Chat!)
            const sideChatSugg = studied.suggestions.find(
              (s) => s.actionKind === "start_side_chat",
            )!;
            const sideImpersonateExit = yield* svc
              .decideGoalSuggestion({
                threadId: sideThread,
                goalId: goalActive,
                suggestionId: sideChatSugg.suggestionId,
                decision: "accept",
              })
              .pipe(Effect.exit);
            expect(Exit.isFailure(sideImpersonateExit)).toBe(true);
            expect(createdSideCallers).toHaveLength(0);

            // 5. P2 #9: Concurrent `accept` + `dismiss` race on same suggestion is blocked by inFlightSuggestions!
            holdNextSideChat = true;
            const acceptFiber = yield* svc
              .decideGoalSuggestion({
                threadId: launched.threadId,
                goalId: goalActive,
                suggestionId: sideChatSugg.suggestionId,
                decision: "accept",
              })
              .pipe(Effect.forkChild);
            yield* Deferred.await(acceptStarted);
            const racingDismissExit = yield* svc
              .decideGoalSuggestion({
                threadId: launched.threadId,
                goalId: goalActive,
                suggestionId: sideChatSugg.suggestionId,
                decision: "dismiss",
              })
              .pipe(Effect.exit);
            expect(Exit.isFailure(racingDismissExit)).toBe(true);
            yield* Deferred.succeed(acceptRelease, undefined);
            const acceptRes = yield* Fiber.join(acceptFiber);
            expect(acceptRes.status).toBe("accepted");
            expect(createdSideCallers).toEqual([launched.threadId]);

            // 6. P1 #3.1: decideGoalSuggestion rejects suggestion whose payload.initialPrompt contains forgotten CJK!
            const cjkSuggId = taskKey("sugg-cjk-payload");
            yield* Effect.promise(() =>
              bkStore.upsertEntry(launched.id, {
                goalId: goalSideOrigin,
                briefingSummary: "Side goal summary",
                lastStudiedAt: NOW_ISO,
                usedModel: true,
                updates: [],
                suggestions: [
                  {
                    suggestionId: cjkSuggId,
                    title: "Benign title",
                    reason: "Benign reason",
                    actionKind: "start_side_chat",
                    payload: {
                      actionKind: "start_side_chat",
                      chatTitle: "Benign chat",
                      initialPrompt: "Review 2027年量子机密项目 details",
                    },
                    status: "pending",
                    fingerprint: taskKey("fp-cjk-payload"),
                    createdAt: NOW_ISO,
                  },
                ],
              }),
            );
            const cjkDecideExit = yield* svc
              .decideGoalSuggestion({
                threadId: launched.threadId,
                goalId: goalSideOrigin,
                suggestionId: cjkSuggId,
                decision: "accept",
              })
              .pipe(Effect.exit);
            expect(Exit.isFailure(cjkDecideExit)).toBe(true);

            // 7. P3.2: propose_routine derives deterministic startAt from suggestion.createdAt across retries!
            const routineSugg = studied.suggestions.find(
              (s) => s.actionKind === "propose_routine",
            )!;
            yield* svc.decideGoalSuggestion({
              threadId: launched.threadId,
              goalId: goalActive,
              suggestionId: routineSugg.suggestionId,
              decision: "accept",
            });
            // Reset suggestion to pending to simulate crash before markSuggestionAccepted, then retry!
            yield* Effect.promise(async () => {
              const cur = await bkStore.read(launched.id);
              const entry = cur.entries.find((e) => e.goalId === goalActive)!;
              await bkStore.removeGoal(launched.id, goalActive);
              await bkStore.upsertEntry(launched.id, {
                ...entry,
                suggestions: [{ ...routineSugg, status: "pending" }],
              });
            });
            yield* svc.decideGoalSuggestion({
              threadId: launched.threadId,
              goalId: goalActive,
              suggestionId: routineSugg.suggestionId,
              decision: "accept",
            });
            expect(recordedStartAts).toHaveLength(2);
            expect(recordedStartAts[0]).toBe(recordedStartAts[1]);

            // 8. P3.1: removeGoal cleans up bookkeeping AND notifies live subscribers!
            const changeFiber = yield* Stream.runHead(svc.changes).pipe(Effect.forkChild);
            yield* Effect.promise(() => bkStore.removeGoal(launched.id, goalActive));
            const changeFired = yield* Fiber.join(changeFiber);
            expect(Option.isSome(changeFired)).toBe(true);

            // 9. P2 #8: Corrupt goal-meta fails CLOSED in runDue (0 goals studied) & studyGoalNow!
            const gmFile = `${stateDir}/pavra/goal-meta/${launched.id}.json`;
            yield* Effect.promise(() => NodeFSP.writeFile(gmFile, "{corrupt-goal-meta", "utf8"));
            const promptsBeforeCorrupt = observedGoalPrompts.length;
            yield* svc.runDue;
            expect(observedGoalPrompts.length).toBe(promptsBeforeCorrupt);
            const corruptStudyExit = yield* svc
              .studyGoalNow(launched.threadId, goalActive)
              .pipe(Effect.exit);
            expect(Exit.isFailure(corruptStudyExit)).toBe(true);
          }).pipe(Effect.provide(coordLayer));

          // 10. P1 #5.2: Forget-by-sourceHandle (EMPTY query!) scrubs preferencesProjection & feedEnrichment (category/kicker/why/sources/provenance/CJK)!
          const feedItemId = taskKey("forget-handle-feed-item");
          const tasteFile = feedTasteFile(stateDir, launched, launched.threadId);
          yield* Effect.promise(() =>
            tasteFile.write({
              ...defaultFeedTaste(launched.id, launched.threadId),
              preferencesProjection: {
                summary: "User likes distributed systems and general tech digests.",
                updatedAt: NOW_ISO,
                feedbackCountAtSynthesis: 5,
              },
              editorialProvenance: [
                {
                  itemId: feedItemId,
                  kind: "feed",
                  requestMessageId: "req-src-handle-only",
                  answerMessageId: "ans-src-handle-only",
                },
              ],
              feedEnrichment: [
                {
                  itemId: feedItemId,
                  kicker: "Digest",
                  category: "Tech",
                  whyDidISeeThis: "Related to your chat.",
                  sources: [
                    {
                      title: "Public Article",
                      url: "https://docs.example.com/a",
                      publisher: "Docs",
                    },
                  ],
                },
                {
                  itemId: taskKey("forget-cjk-enrich-cat"),
                  kicker: "Update",
                  category: "量子机密项目追踪",
                  whyDidISeeThis: "General news.",
                  sources: [
                    {
                      title: "Other Article",
                      url: "https://docs.example.com/b",
                      publisher: "Docs",
                    },
                  ],
                },
              ],
            }),
          );
          const convFile = conversationFile(stateDir, launched, launched.threadId);
          const c0 = yield* Effect.promise(() => convFile.read());
          yield* Effect.promise(() =>
            convFile.write({
              ...c0,
              sequence: c0.sequence + 1,
              notes: [
                {
                  id: taskKey("note-src-handle"),
                  summary: "量子机密项目",
                  updatedAt: NOW_ISO,
                  source: {
                    kind: "message",
                    threadId: launched.threadId,
                    messageId: "req-src-handle-only",
                  },
                },
              ],
            }),
          );
          const handlePlan = yield* Effect.promise(() =>
            buildForgetPlan({
              stateDir,
              binding: launched,
              threadId: launched.threadId,
              sourceHandle: `message:${launched.threadId}:req-src-handle-only`,
              nowIso: NOW_ISO,
            }),
          );
          expect(handlePlan.plan.query ?? "").toBe("");
          yield* Effect.promise(() =>
            executeForgetSweep({
              stateDir,
              binding: launched,
              storedPlan: handlePlan,
              targetIds: handlePlan.plan.targets.map((t) => t.targetId),
              nowIso: NOW_ISO,
            }),
          );
          const tasteAfterHandleForget = yield* Effect.promise(() => tasteFile.read());
          // Main-scope Forget clears preferencesProjection unconditionally!
          expect(tasteAfterHandleForget.preferencesProjection).toBeUndefined();
          // Provenance-linked enrichment AND CJK-category enrichment are BOTH scrubbed!
          expect(tasteAfterHandleForget.feedEnrichment ?? []).toHaveLength(0);

          // 11. P3.6: proactiveEditions crash recovery preserves staged feedEnrichment AND ideaExecMeta!
          const pStore = proactiveEditionsStore(stateDir, launched, launched.threadId);
          const recoveredFeedId = taskKey("crash-rec-feed");
          const recoveredIdeaId = taskKey("crash-rec-idea");
          const cNow = yield* Effect.promise(() => convFile.read());
          const nextSeq = cNow.sequence + 1;
          yield* Effect.promise(() =>
            pStore.stagePendingEdition({
              expectedConvSequence: nextSeq,
              at: NOW_ISO,
              kind: "morning",
              urgent: false,
              itemCount: 2,
              addedFeedIds: [recoveredFeedId],
              addedIdeaIds: [recoveredIdeaId],
              feedEnrichment: [
                {
                  itemId: recoveredFeedId,
                  kicker: "Recovered",
                  whyDidISeeThis: "Recovered after crash.",
                  stakeType: "watch",
                  sources: [{ title: "Recovered Source", url: "https://docs.example.com/rec" }],
                },
              ],
              ideaExecMeta: [
                {
                  itemId: recoveredIdeaId,
                  threadId: launched.threadId,
                  domain: "work",
                  lane: "exploit",
                  scores: { relevance: 9, novelty: 7, feasibility: 9, value: 8, composite: 8.4 },
                  actionPlan: { target: "goal", title: "Recovered Goal Idea" },
                  buildStatus: "pending",
                  updatedAt: NOW_ISO,
                },
              ],
            }),
          );
          // Simulate conversation commit followed by process crash BEFORE tasteStore / ideaExecStore writes!
          yield* Effect.promise(() =>
            convFile.write({
              ...cNow,
              sequence: nextSeq,
              feed: [
                {
                  id: recoveredFeedId,
                  title: "Recovered Feed",
                  detail: "Details",
                  updatedAt: NOW_ISO,
                  reason: "conversation",
                  source: {
                    kind: "message",
                    threadId: launched.threadId,
                    messageId: "pavra-edition:rec",
                  },
                },
              ],
              ideas: [
                {
                  id: recoveredIdeaId,
                  title: "Recovered Idea",
                  detail: "Details",
                  updatedAt: NOW_ISO,
                  reason: "followUp",
                  source: {
                    kind: "message",
                    threadId: launched.threadId,
                    messageId: "pavra-edition:rec-i",
                  },
                },
              ],
            }),
          );
          // Next read(convSequence) recovers BOTH feedEnrichment and ideaExecMeta cleanly!
          yield* Effect.promise(() => pStore.read(nextSeq));
          const recoveredTaste = yield* Effect.promise(() => tasteFile.read());
          expect(recoveredTaste.feedEnrichment?.some((e) => e.itemId === recoveredFeedId)).toBe(
            true,
          );
          const recoveredExec = yield* Effect.promise(() =>
            ideaExecutionsStore(stateDir).read(launched.id),
          );
          expect(recoveredExec.entries.some((e) => e.itemId === recoveredIdeaId)).toBe(true);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Round 2 (P1 #3.2 journalSchedule origin-aware editorial context, mid-flight Forget during taste projection & commit provenance/enrichment filtering, and P3.4 Main-Chat-only web research)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r2-sched-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));
          const sideChatId = NodeCrypto.randomUUID();
          const sideThread = sideChatThreadId(sideChatId);
          const archivedSideId = NodeCrypto.randomUUID();
          const archivedSideThread = sideChatThreadId(archivedSideId);

          const wsStore = assistantWorkspaceStore(stateDir);
          const ws0 = yield* Effect.promise(() => wsStore.read(launched));
          yield* Effect.promise(() =>
            wsStore.write(launched, {
              ...ws0,
              revision: ws0.revision + 1,
              chats: [
                {
                  threadId: sideThread,
                  title: "Active Side",
                  spaceId: null,
                  archived: false,
                  updatedAt: NOW_ISO,
                },
                {
                  threadId: archivedSideThread,
                  title: "Archived Side",
                  spaceId: null,
                  archived: true,
                  updatedAt: NOW_ISO,
                },
              ],
              saved: [
                {
                  text: "Saved clean public benchmark roadmap",
                  source: { kind: "message", threadId: launched.threadId, messageId: "m-save-ok" },
                  updatedAt: NOW_ISO,
                },
                {
                  text: "Saved secret forgotten in active side chat",
                  source: { kind: "message", threadId: sideThread, messageId: "m-save-side-excl" },
                  updatedAt: NOW_ISO,
                },
                {
                  text: "Saved excerpt from archived side chat",
                  source: {
                    kind: "message",
                    threadId: archivedSideThread,
                    messageId: "m-save-arch",
                  },
                  updatedAt: NOW_ISO,
                },
              ],
              goals: [
                {
                  id: NodeCrypto.randomUUID(),
                  title: "Public Runtime Benchmark Goal",
                  detail: "Track weekly throughput.",
                  spaceId: null,
                  completed: false,
                  source: null,
                  updatedAt: NOW_ISO,
                },
                {
                  id: NodeCrypto.randomUUID(),
                  title: "Archived Side Origin Goal",
                  detail: "From archived side chat.",
                  spaceId: null,
                  completed: false,
                  source: { kind: "message", threadId: archivedSideThread, messageId: "m-g-arch" },
                  updatedAt: NOW_ISO,
                },
              ],
            }),
          );

          // Side-scoped Forget exclusion on sideThread for `m-save-side-excl`
          const vStore = memoryVersionStore(stateDir);
          yield* Effect.promise(() =>
            vStore.writeExclusions({
              version: 1,
              bindingId: launched.id,
              exclusions: [
                {
                  id: NodeCrypto.randomUUID(),
                  scopeKey: `thread:${sideThread}`,
                  sourceHandleHash: fingerprintSourceHandle(
                    `message:${sideThread}:m-save-side-excl`,
                  ),
                  normalizedV2: true as const,
                  createdAt: NOW_ISO,
                },
              ],
            }),
          );

          // Enable Feed brief on BOTH main & side chat, and seed enough taste feedback for taste projection on Main!
          yield* Effect.promise(() =>
            feedBriefFile(stateDir, launched, launched.threadId).write({
              version: 1,
              bindingId: launched.id,
              threadId: launched.threadId,
              text: "Focus on open-source AI runtime benchmarks.",
              updatedAt: NOW_ISO,
              lastAttemptAt: null,
              lastGeneratedAt: null,
              lastResult: null,
              cooldownUntil: null,
              lastScheduledSlot: null,
            }),
          );
          yield* Effect.promise(() =>
            feedBriefFile(stateDir, launched, sideThread).write({
              version: 1,
              bindingId: launched.id,
              threadId: sideThread,
              text: "Side chat private research notes.",
              updatedAt: NOW_ISO,
              lastAttemptAt: null,
              lastGeneratedAt: null,
              lastResult: null,
              cooldownUntil: null,
              lastScheduledSlot: null,
            }),
          );
          const mainTasteFile = feedTasteFile(stateDir, launched, launched.threadId);
          yield* Effect.promise(() =>
            mainTasteFile.write({
              ...defaultFeedTaste(launched.id, launched.threadId),
              lovedIds: [taskKey("l1"), taskKey("l2"), taskKey("l3")],
              tasteTerms: ["runtime", "benchmarks", "compilers"],
              feedbackEventCount: 4,
            }),
          );

          const webSearchCalls: string[] = [];
          const pickPrompts: string[] = [];
          let injectMidFlightForgetOnTasteProj = true;
          let injectMidFlightProvenanceForget = true;
          const verifiedUrl = "https://docs.example.com/runtime-r2";

          const fakeRunner = {
            runStructuredJson: (input: {
              readonly prompt: string;
              readonly objective: string;
              readonly decodeOutput: (v: unknown) => Option.Option<unknown>;
            }) =>
              Effect.promise(async () => {
                if (input.prompt.includes("Synthesize a concise editorial taste profile")) {
                  if (injectMidFlightForgetOnTasteProj) {
                    injectMidFlightForgetOnTasteProj = false;
                    // Simulate a mid-flight Forget adding a new exclusion WHILE taste projection LLM runs!
                    const cur = await vStore.readExclusions(launched.id);
                    await vStore.writeExclusions({
                      ...cur,
                      exclusions: [
                        ...cur.exclusions,
                        makeExclusion({
                          scopeKey: `binding:${launched.id}`,
                          text: "MidFlightForgottenTopic",
                        }),
                      ],
                    });
                  }
                  const decoded = input.decodeOutput({
                    summary: "Prefers runtime benchmarks and compiler performance updates.",
                  });
                  return {
                    ok: true as const,
                    value: Option.getOrThrow(decoded),
                    modelSelection: MODEL_SELECTION,
                    stepsUsed: 1,
                    toolCallsMade: 0,
                  };
                }
                if (input.prompt.includes("pulse:pick")) {
                  pickPrompts.push(input.prompt);
                  const decoded = input.decodeOutput({
                    beats: [
                      {
                        kind: "web",
                        angle: "Runtime benchmarks",
                        query: "open source runtime benchmarks",
                        readerLink: "brief",
                      },
                    ],
                  });
                  return {
                    ok: true as const,
                    value: Option.getOrThrow(decoded),
                    modelSelection: MODEL_SELECTION,
                    stepsUsed: 1,
                    toolCallsMade: 0,
                  };
                }
                if (input.prompt.includes("pulse:research")) {
                  if (injectMidFlightProvenanceForget) {
                    injectMidFlightProvenanceForget = false;
                    // Simulate mid-flight Forget of the originating message `req-main-1` BEFORE commit!
                    const cur = await vStore.readExclusions(launched.id);
                    await vStore.writeExclusions({
                      ...cur,
                      exclusions: [
                        ...cur.exclusions,
                        {
                          id: NodeCrypto.randomUUID(),
                          scopeKey: `binding:${launched.id}`,
                          sourceHandleHash: fingerprintSourceHandle(
                            `message:${launched.threadId}:req-main-1`,
                          ),
                          normalizedV2: true as const,
                          createdAt: NOW_ISO,
                        },
                      ],
                    });
                  }
                  const decoded = input.decodeOutput({
                    items: [
                      {
                        title: "Runtime Benchmark Update",
                        detail: "Throughput improved on public benchmarks.",
                        kicker: "Runtime",
                        whyDidISeeThis: "Follows your brief.",
                        readerLink: "brief",
                        stakeType: "inform",
                        sourceUrls: [verifiedUrl],
                      },
                    ],
                  });
                  return {
                    ok: true as const,
                    value: Option.getOrThrow(decoded),
                    modelSelection: MODEL_SELECTION,
                    stepsUsed: 1,
                    toolCallsMade: 0,
                  };
                }
                // Scored ideas discovery
                pickPrompts.push(input.prompt);
                const decoded = input.decodeOutput({
                  ideas: [
                    {
                      title: "Automate Weekly Runtime Benchmark",
                      detail: "Track runtime throughput weekly.",
                      domain: "work",
                      lane: "exploit",
                      scores: { relevance: 8, novelty: 7, feasibility: 9, value: 8, composite: 8 },
                      actionPlan: {
                        target: "goal",
                        title: "Automate Weekly Runtime Benchmark",
                      },
                    },
                  ],
                });
                return {
                  ok: true as const,
                  value: Option.getOrThrow(decoded),
                  modelSelection: MODEL_SELECTION,
                  stepsUsed: 1,
                  toolCallsMade: 0,
                };
              }),
          } as unknown as PavraBackgroundRunner["Service"];

          const fakeWebResearch = PavraWebResearch.of({
            search: (query) => {
              webSearchCalls.push(query);
              return Effect.succeed([
                {
                  title: "Runtime Benchmark Article",
                  url: verifiedUrl,
                  snippet: "Public benchmark report.",
                  publisher: "Docs Example",
                },
              ]);
            },
            fetchReadableArticle: () =>
              Effect.succeed({
                url: verifiedUrl,
                title: "Runtime Benchmark Article",
                text: "Detailed public runtime benchmark measurements.",
                publisher: "Docs Example",
              }),
            verifyPublicUrl: (url) =>
              Effect.succeed({
                url: new URL(url),
                addresses: [{ address: "93.184.216.34", family: 4 }],
              }),
          });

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
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: launched,
                    projectId: launched.projectId,
                    archived: false,
                    threadId: tid,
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
                      saved: ws.saved,
                      goals: ws.goals,
                    })),
                  ),
                updateWorkspace: () => Effect.void,
                commitPage: () => Effect.succeed(true),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraTaskEngine, {
                subscribe: () => Stream.make([]),
              } as unknown as PavraTaskEngine["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getTimelinePage: (tid: ThreadId) =>
                  Effect.succeed({
                    items: [
                      {
                        visibility: "local",
                        sourceThreadId: tid,
                        item: {
                          type: "user_message",
                          threadId: tid,
                          runId: tid === launched.threadId ? "run-main-1" : "run-side-1",
                          messageId: tid === launched.threadId ? "req-main-1" : "req-side-1",
                          createdBy: "user",
                          text: "Let's check runtime benchmarks for our release.",
                          updatedAt: DateTime.makeUnsafe("2026-12-26T09:00:00.000Z"),
                        },
                      },
                      {
                        visibility: "local",
                        sourceThreadId: tid,
                        item: {
                          type: "assistant_message",
                          threadId: tid,
                          runId: tid === launched.threadId ? "run-main-1" : "run-side-1",
                          messageId: tid === launched.threadId ? "ans-main-1" : "ans-side-1",
                          text: "Sure, we can track public open-source runtime benchmarks.",
                          streaming: false,
                          status: "completed",
                          updatedAt: DateTime.makeUnsafe("2026-12-26T09:00:05.000Z"),
                        },
                      },
                    ],
                    hasMore: false,
                  }),
                getShellSnapshot: () =>
                  Effect.succeed({
                    threads: [
                      {
                        id: sideThread,
                        projectId: launched.projectId,
                        latestRunId: "run-side-1",
                        activeRunId: null,
                        archivedAt: null,
                        deletedAt: null,
                        updatedAt: "2026-12-26T09:00:05.000Z",
                        lastCompletedRunAt: "2026-12-26T09:00:05.000Z",
                      },
                      {
                        id: launched.threadId,
                        projectId: launched.projectId,
                        latestRunId: "run-main-1",
                        activeRunId: null,
                        archivedAt: null,
                        deletedAt: null,
                        updatedAt: "2026-12-26T09:00:05.000Z",
                        lastCompletedRunAt: "2026-12-26T09:00:05.000Z",
                      },
                    ],
                    archivedThreads: [],
                  }),
                getThreadShell: (tid: ThreadId) =>
                  Effect.succeed({
                    id: tid,
                    projectId: launched.projectId,
                    latestRunId: tid === launched.threadId ? "run-main-1" : "run-side-1",
                    activeRunId: null,
                    archivedAt: null,
                    deletedAt: null,
                    updatedAt: "2026-12-26T09:00:05.000Z",
                    lastCompletedRunAt: "2026-12-26T09:00:05.000Z",
                  }),
                hasReceipt: () => Effect.succeed(false),
                sendToThread: () => Effect.void,
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () => Effect.succeed(null),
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
            const svc = yield* PavraJournalService.PavraJournalService;
            // Request manual regenerate on SIDE chat first -> MUST NOT call webResearch.search (P3.4)!
            const sideView = Option.getOrThrow(yield* Stream.runHead(svc.subscribe(sideThread)));
            yield* svc.update({
              threadId: sideThread,
              revision: sideView.revision,
              change: { action: "regenerateFeed" },
            });
            // Run tick (processes side chat + main chat)
            yield* svc.tick;

            // Only Main Chat could trigger webSearch (side chat NEVER triggers webSearch!)
            expect(webSearchCalls).toEqual(["open source runtime benchmarks"]);

            // Origin-aware context filtering: neither archived-side goal/saved NOR side-forgotten saved reached LLM prompts!
            const joinedPrompts = pickPrompts.join("\n");
            expect(joinedPrompts).toContain("Public Runtime Benchmark Goal");
            expect(joinedPrompts).not.toContain("Archived Side Origin Goal");
            expect(joinedPrompts).not.toContain("Saved secret forgotten in active side chat");
            expect(joinedPrompts).not.toContain("Saved excerpt from archived side chat");

            // Mid-flight Forget during taste projection prevented preferencesProjection from persisting!
            const tasteAfter = yield* Effect.promise(() => mainTasteFile.read());
            expect(tasteAfter.preferencesProjection).toBeUndefined();

            // Mid-flight Forget of originating message `req-main-1` dropped BOTH the derived web feed item AND scored idea BEFORE commit!
            const convAfter = yield* Effect.promise(() =>
              conversationFile(stateDir, launched, launched.threadId).read(),
            );
            expect(convAfter.feed.some((item) => item.title === "Runtime Benchmark Update")).toBe(
              false,
            );
            expect(
              convAfter.ideas.some((item) => item.title === "Automate Weekly Runtime Benchmark"),
            ).toBe(false);
            expect(tasteAfter.feedEnrichment ?? []).toHaveLength(0);
            const execAfter = yield* Effect.promise(() =>
              ideaExecutionsStore(stateDir).read(launched.id),
            );
            expect(execAfter.entries).toHaveLength(0);
          }).pipe(Effect.provide(svcLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Round 2 Final (P1 Contributing Side-Chat Mid-Flight Forget & Archive + P2 Mid-Flight goal-meta Pause/Archive/Corrupt during studyGoalNow)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r2f-goals-" });
          const secretsDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r2f-sec-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));
          const sideA = sideChatThreadId(NodeCrypto.randomUUID());
          const coordId = taskKey("coord-r2f");
          const goalMain = NodeCrypto.randomUUID();

          const wsStore = assistantWorkspaceStore(stateDir);
          const vStore = memoryVersionStore(stateDir);
          const gmStore = goalMetaStore(stateDir);
          const bkStore = goalBookkeepingStore(stateDir);

          const writeWorkspaceWithSide = async (archived: boolean) => {
            const cur = await wsStore.read(launched);
            await wsStore.write(launched, {
              ...cur,
              revision: cur.revision + 1,
              chats: [
                {
                  threadId: sideA,
                  title: "Side Chat A",
                  spaceId: null,
                  archived,
                  updatedAt: NOW_ISO,
                },
              ],
              goals: [
                {
                  id: goalMain,
                  title: "Ship Release Tracker",
                  detail: "Track final rollout readiness.",
                  spaceId: null,
                  completed: false,
                  source: null,
                  updatedAt: NOW_ISO,
                },
              ],
            });
          };
          yield* Effect.promise(() => writeWorkspaceWithSide(false));
          yield* Effect.promise(() =>
            vStore.writeClaims({
              version: 1,
              bindingId: launched.id,
              claims: [
                {
                  claimId: NodeCrypto.randomUUID(),
                  kind: "fact",
                  salience: "high",
                  confidence: 0.9,
                  speaker: "user",
                  text: "Ship Release Tracker depends on ZZZ999 verification.",
                  evidenceHandles: [
                    {
                      sourceKind: "message",
                      threadId: sideA,
                      messageId: "m-side-zzz",
                      observedAt: NOW_ISO,
                    },
                  ],
                  status: "active",
                  createdAt: NOW_ISO,
                  updatedAt: NOW_ISO,
                },
              ],
            }),
          );

          let midFlightHook: (() => Promise<void>) | null = null;
          let nextLlmOutput: {
            readonly briefingSummary: string;
            readonly updateSummary?: string;
            readonly suggestions?: readonly unknown[];
          } = {
            briefingSummary: "Ship Release Tracker references ZZZ999 verification.",
            updateSummary: "Reviewed ZZZ999 verification notes.",
            suggestions: [
              {
                title: "Verify ZZZ999 checklist",
                reason: "Ensure ZZZ999 passes before launch.",
                actionKind: "start_side_chat",
                chatTitle: "ZZZ999 follow-up",
                initialPrompt: "Inspect ZZZ999 verification status.",
              },
            ],
          };
          const seenPrompts: string[] = [];

          const svcLayer = Layer.effect(
            PavraGoalBookkeepingService.PavraGoalBookkeepingService,
            PavraGoalBookkeepingService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
                secretsDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: {
                  role: "coordinator",
                  id: coordId,
                  name: "Spark",
                  members: [],
                  createdAt: NOW_ISO,
                },
                resolve: () => Effect.succeed(launched),
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: launched,
                    projectId: launched.projectId,
                    archived: false,
                    threadId: tid,
                  }),
                updateWorkspace: () => Effect.void,
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraBackgroundRunner, {
                runStructuredJson: (input: {
                  readonly prompt: string;
                  readonly decodeOutput: (v: unknown) => Option.Option<unknown>;
                }) =>
                  Effect.promise(async () => {
                    seenPrompts.push(input.prompt);
                    if (midFlightHook) {
                      const hook = midFlightHook;
                      midFlightHook = null;
                      await hook();
                    }
                    const decoded = input.decodeOutput({
                      briefingSummary: nextLlmOutput.briefingSummary,
                      ...(nextLlmOutput.updateSummary
                        ? { updateSummary: nextLlmOutput.updateSummary }
                        : {}),
                      suggestions: nextLlmOutput.suggestions ?? [],
                    });
                    return {
                      ok: true as const,
                      value: Option.getOrThrow(decoded),
                      modelSelection: MODEL_SELECTION,
                      stepsUsed: 1,
                      toolCallsMade: 0,
                    };
                  }),
              } as unknown as PavraBackgroundRunner["Service"]),
            ),
          );

          const clearAllExclusions = async () => {
            await vStore.writeExclusions({ version: 1, bindingId: launched.id, exclusions: [] });
            await NodeFSP.rm(memoryStatePaths(stateDir, launched.id).sideExclusionsFile, {
              force: true,
            });
          };

          yield* Effect.gen(function* () {
            const svc = yield* PavraGoalBookkeepingService.PavraGoalBookkeepingService;

            // 1. Mid-flight Side-Chat Forget (`scopeKey: "thread:<SIDE_A>"`) on active side-chat claim `ZZZ999`
            midFlightHook = async () => {
              await vStore.writeExclusions({
                version: 1,
                bindingId: launched.id,
                exclusions: [
                  makeExclusion({
                    scopeKey: `thread:${sideA}`,
                    text: "ZZZ999",
                  }),
                ],
              });
            };
            const forgetExit = yield* svc
              .studyGoalNow(launched.threadId, goalMain)
              .pipe(Effect.exit);
            expect(Exit.isFailure(forgetExit)).toBe(true);
            expect(seenPrompts.at(-1)).toContain("ZZZ999");
            const afterForget = yield* Effect.promise(() => bkStore.read(launched.id));
            expect(afterForget.entries).toHaveLength(0);
            expect(JSON.stringify(afterForget)).not.toContain("ZZZ999");

            // 2. Mid-flight Side-Chat Forget (`scopeKey: "thread:<SIDE_A>"`) on side-scoped token echoed in LLM output
            yield* Effect.promise(clearAllExclusions);
            nextLlmOutput = {
              briefingSummary: "Summary echoing SIDE_ECHO_777 from side chat.",
              suggestions: [],
            };
            midFlightHook = async () => {
              await vStore.writeExclusions({
                version: 1,
                bindingId: launched.id,
                exclusions: [
                  makeExclusion({
                    scopeKey: `thread:${sideA}`,
                    text: "SIDE_ECHO_777",
                  }),
                ],
              });
            };
            const echoExit = yield* svc.studyGoalNow(launched.threadId, goalMain).pipe(Effect.exit);
            expect(Exit.isFailure(echoExit)).toBe(true);
            expect(seenPrompts.at(-1)).toContain("ZZZ999");
            const afterEcho = yield* Effect.promise(() => bkStore.read(launched.id));
            expect(afterEcho.entries).toHaveLength(0);
            expect(JSON.stringify(afterEcho)).not.toContain("SIDE_ECHO_777");

            // 3. Mid-flight Side-Chat archive during studyGoalNow -> MUST NOT commit even clean LLM output!
            yield* Effect.promise(clearAllExclusions);
            nextLlmOutput = {
              briefingSummary: "Clean summary after side chat archived mid-flight.",
              suggestions: [],
            };
            midFlightHook = async () => {
              await writeWorkspaceWithSide(true);
            };
            const archiveExit = yield* svc
              .studyGoalNow(launched.threadId, goalMain)
              .pipe(Effect.exit);
            expect(Exit.isFailure(archiveExit)).toBe(true);
            expect(seenPrompts.at(-1)).toContain("ZZZ999");
            const afterArchive = yield* Effect.promise(() => bkStore.read(launched.id));
            expect(afterArchive.entries).toHaveLength(0);

            // 4. P2: Mid-flight `goal-meta` pause -> post-LLM check skips without persisting!
            yield* Effect.promise(() => writeWorkspaceWithSide(false));
            midFlightHook = async () => {
              await gmStore.upsert(launched.id, goalMain, {
                origin: "user_goal",
                status: "paused",
              });
            };
            const pausedExit = yield* svc
              .studyGoalNow(launched.threadId, goalMain)
              .pipe(Effect.exit);
            expect(Exit.isFailure(pausedExit)).toBe(true);
            expect((yield* Effect.promise(() => bkStore.read(launched.id))).entries).toHaveLength(
              0,
            );

            // 5. P2: Mid-flight `goal-meta` archive -> post-LLM check skips without persisting!
            yield* Effect.promise(() =>
              gmStore.upsert(launched.id, goalMain, {
                origin: "user_goal",
                status: "active",
              }),
            );
            midFlightHook = async () => {
              await gmStore.upsert(launched.id, goalMain, {
                origin: "user_goal",
                status: "archived",
              });
            };
            const metaArchiveExit = yield* svc
              .studyGoalNow(launched.threadId, goalMain)
              .pipe(Effect.exit);
            expect(Exit.isFailure(metaArchiveExit)).toBe(true);
            expect((yield* Effect.promise(() => bkStore.read(launched.id))).entries).toHaveLength(
              0,
            );

            // 6. P2: Mid-flight corrupt `goal-meta` -> post-LLM check fails closed without persisting!
            yield* Effect.promise(() =>
              gmStore.upsert(launched.id, goalMain, {
                origin: "user_goal",
                status: "active",
              }),
            );
            midFlightHook = async () => {
              await NodeFSP.writeFile(
                `${stateDir}/pavra/goal-meta/${launched.id}.json`,
                "{corrupt-mid-flight-goal-meta",
                "utf8",
              );
            };
            const corruptMetaExit = yield* svc
              .studyGoalNow(launched.threadId, goalMain)
              .pipe(Effect.exit);
            expect(Exit.isFailure(corruptMetaExit)).toBe(true);
            expect((yield* Effect.promise(() => bkStore.read(launched.id))).entries).toHaveLength(
              0,
            );
          }).pipe(Effect.provide(svcLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Round 2 Final (P1 Contributing Side-Chat Mid-Flight Forget & Archive during Main Chat regenerateFeed & Taste Projection)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r2f-feed-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));
          const sideA = sideChatThreadId(NodeCrypto.randomUUID());

          const wsStore = assistantWorkspaceStore(stateDir);
          const vStore = memoryVersionStore(stateDir);
          const mainTasteFile = feedTasteFile(stateDir, launched, launched.threadId);
          const mainBriefFile = feedBriefFile(stateDir, launched, launched.threadId);
          const mainConvFile = conversationFile(stateDir, launched, launched.threadId);
          const execStore = ideaExecutionsStore(stateDir);

          const writeWorkspaceWithSide = async (archived: boolean) => {
            const cur = await wsStore.read(launched);
            await wsStore.write(launched, {
              ...cur,
              revision: cur.revision + 1,
              chats: [
                {
                  threadId: sideA,
                  title: "Side Research A",
                  spaceId: null,
                  archived,
                  updatedAt: NOW_ISO,
                },
              ],
              saved: [
                {
                  text: "Bookmark for MidFlightToken888 benchmark target",
                  source: {
                    kind: "message",
                    threadId: sideA,
                    messageId: "m-side-saved-888",
                  },
                  updatedAt: NOW_ISO,
                },
              ],
              goals: [
                {
                  id: NodeCrypto.randomUUID(),
                  title: "Track MidFlightToken888 Launch",
                  detail: "Monitor weekly readiness.",
                  spaceId: null,
                  completed: false,
                  source: {
                    kind: "message",
                    threadId: sideA,
                    messageId: "m-side-goal-888",
                  },
                  updatedAt: NOW_ISO,
                },
              ],
            });
          };
          yield* Effect.promise(() => writeWorkspaceWithSide(false));

          const resetBriefAndTaste = async () => {
            await mainBriefFile.write({
              version: 1,
              bindingId: launched.id,
              threadId: launched.threadId,
              text: "Focus on local systems tooling.",
              updatedAt: "2026-12-25T00:00:00.000Z" as IsoDateTime,
              lastAttemptAt: null,
              lastGeneratedAt: null,
              lastResult: null,
              cooldownUntil: null,
              lastScheduledSlot: null,
            });
            await mainTasteFile.write({
              ...defaultFeedTaste(launched.id, launched.threadId),
              lovedIds: [taskKey("lf1"), taskKey("lf2"), taskKey("lf3")],
              tasteTerms: ["systems", "tooling", "benchmarks"],
              feedbackEventCount: 4,
            });
          };
          yield* Effect.promise(resetBriefAndTaste);

          const clearAllExclusions = async () => {
            await vStore.writeExclusions({ version: 1, bindingId: launched.id, exclusions: [] });
            await NodeFSP.rm(memoryStatePaths(stateDir, launched.id).sideExclusionsFile, {
              force: true,
            });
          };

          const verifiedUrl = "https://docs.example.com/midflight-888";
          let phaseMode:
            | "mid_forget"
            | "mid_handle_forget"
            | "mid_archive_feed"
            | "mid_archive_taste"
            | "mid_corrupt_pins" = "mid_forget";
          const seenFeedPickPrompts: string[] = [];

          const fakeRunner = {
            runStructuredJson: (input: {
              readonly prompt: string;
              readonly objective: string;
              readonly decodeOutput: (v: unknown) => Option.Option<unknown>;
            }) =>
              Effect.promise(async () => {
                if (input.prompt.includes("Synthesize a concise editorial taste profile")) {
                  if (phaseMode === "mid_archive_taste") {
                    await writeWorkspaceWithSide(true);
                  }
                  const decoded = input.decodeOutput({
                    summary: "Prefers systems tooling and benchmark digests.",
                  });
                  return {
                    ok: true as const,
                    value: Option.getOrThrow(decoded),
                    modelSelection: MODEL_SELECTION,
                    stepsUsed: 1,
                    toolCallsMade: 0,
                  };
                }
                if (input.prompt.includes("pulse:pick")) {
                  seenFeedPickPrompts.push(input.prompt);
                  const decoded = input.decodeOutput({
                    beats: [
                      {
                        kind: "web",
                        angle: "Systems tooling update",
                        query: "systems tooling benchmarks",
                        readerLink: "goal",
                      },
                    ],
                  });
                  return {
                    ok: true as const,
                    value: Option.getOrThrow(decoded),
                    modelSelection: MODEL_SELECTION,
                    stepsUsed: 1,
                    toolCallsMade: 0,
                  };
                }
                if (input.prompt.includes("pulse:research")) {
                  if (phaseMode === "mid_forget") {
                    // Mid-flight Side-Chat Forget (`scopeKey: "thread:<SIDE_A>"`) ONLY!
                    await vStore.writeExclusions({
                      version: 1,
                      bindingId: launched.id,
                      exclusions: [
                        makeExclusion({
                          scopeKey: `thread:${sideA}`,
                          text: "MidFlightToken888",
                        }),
                      ],
                    });
                  } else if (phaseMode === "mid_handle_forget") {
                    // Mid-flight source-handle-only Side-Chat Forget (`scopeKey: "thread:<SIDE_A>"`)
                    await vStore.writeExclusions({
                      version: 1,
                      bindingId: launched.id,
                      exclusions: [
                        {
                          id: NodeCrypto.randomUUID(),
                          scopeKey: `thread:${sideA}`,
                          sourceHandleHash: fingerprintSourceHandle(
                            `message:${sideA}:m-side-goal-888`,
                          ),
                          normalizedV2: true as const,
                          createdAt: NOW_ISO,
                        },
                      ],
                    });
                  } else if (phaseMode === "mid_archive_feed") {
                    await writeWorkspaceWithSide(true);
                  } else if (phaseMode === "mid_corrupt_pins") {
                    await NodeFSP.mkdir(`${stateDir}/pavra/chat-pins`, { recursive: true });
                    await NodeFSP.writeFile(
                      `${stateDir}/pavra/chat-pins/${launched.id}.json`,
                      "{corrupt-pins-mid-flight",
                      "utf8",
                    );
                  }
                  const decoded = input.decodeOutput({
                    items: [
                      {
                        title:
                          phaseMode === "mid_forget"
                            ? "MidFlightToken888 Release Notes"
                            : "Post-Archive Side Contaminated Feed Card",
                        detail:
                          phaseMode === "mid_forget"
                            ? "Benchmark updates for MidFlightToken888."
                            : "Derived before side chat was archived mid-flight.",
                        kicker: phaseMode === "mid_forget" ? "MidFlightToken888" : "Systems",
                        emoji: "⚡",
                        whyDidISeeThis:
                          phaseMode === "mid_forget"
                            ? "Follows your MidFlightToken888 goal."
                            : "Follows your active goal.",
                        readerLink: "goal",
                        stakeType: "inform",
                        sourceUrls: [verifiedUrl],
                      },
                    ],
                  });
                  return {
                    ok: true as const,
                    value: Option.getOrThrow(decoded),
                    modelSelection: MODEL_SELECTION,
                    stepsUsed: 1,
                    toolCallsMade: 0,
                  };
                }
                // Scored Ideas discovery
                const decoded = input.decodeOutput({
                  ideas: [
                    {
                      title:
                        phaseMode === "mid_forget"
                          ? "Prepare MidFlightToken888 Rollout"
                          : "Post-Archive Side Contaminated Idea",
                      detail:
                        phaseMode === "mid_forget"
                          ? "Organize MidFlightToken888 verification steps."
                          : "Idea generated while side chat was still active.",
                      domain: "work",
                      lane: "exploit",
                      scores: {
                        relevance: 9,
                        novelty: 7,
                        feasibility: 9,
                        value: 8,
                        composite: 8.4,
                      },
                      actionPlan: {
                        target: "goal",
                        title:
                          phaseMode === "mid_forget"
                            ? "MidFlightToken888 Rollout Plan"
                            : "Post-Archive Plan",
                      },
                    },
                  ],
                });
                return {
                  ok: true as const,
                  value: Option.getOrThrow(decoded),
                  modelSelection: MODEL_SELECTION,
                  stepsUsed: 1,
                  toolCallsMade: 0,
                };
              }),
          } as unknown as PavraBackgroundRunner["Service"];

          const fakeWebResearch = PavraWebResearch.of({
            search: () =>
              Effect.succeed([
                {
                  title: "Systems Tooling Benchmarks",
                  url: verifiedUrl,
                  snippet: "Public benchmark notes.",
                  publisher: "Docs Example",
                },
              ]),
            fetchReadableArticle: () =>
              Effect.succeed({
                url: verifiedUrl,
                title: "Systems Tooling Benchmarks",
                text: "Detailed public systems tooling measurements.",
                publisher: "Docs Example",
              }),
            verifyPublicUrl: (url) =>
              Effect.succeed({
                url: new URL(url),
                addresses: [{ address: "93.184.216.34", family: 4 }],
              }),
          });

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
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: launched,
                    projectId: launched.projectId,
                    archived: false,
                    threadId: tid,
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
                      saved: ws.saved,
                      goals: ws.goals,
                    })),
                  ),
                updateWorkspace: () => Effect.void,
                commitPage: () => Effect.succeed(true),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraTaskEngine, {
                subscribe: () => Stream.make([]),
              } as unknown as PavraTaskEngine["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getTimelinePage: () => Effect.succeed({ items: [], hasMore: false }),
                getShellSnapshot: () =>
                  Effect.succeed({
                    threads: [
                      {
                        id: launched.threadId,
                        projectId: launched.projectId,
                        latestRunId: null,
                        activeRunId: null,
                        archivedAt: null,
                        deletedAt: null,
                      },
                    ],
                    archivedThreads: [],
                  }),
                getThreadShell: () =>
                  Effect.succeed({
                    id: launched.threadId,
                    projectId: launched.projectId,
                    latestRunId: null,
                    activeRunId: null,
                    archivedAt: null,
                    deletedAt: null,
                  }),
                hasReceipt: () => Effect.succeed(false),
                sendToThread: () => Effect.void,
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () => Effect.succeed(null),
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
            const svc = yield* PavraJournalService.PavraJournalService;

            // 1. Mid-flight Side-Chat Forget (`scopeKey: "thread:<SIDE_A>"`) during Main Chat regenerateFeed
            phaseMode = "mid_forget";
            const snap0 = Option.getOrThrow(
              yield* Stream.runHead(svc.subscribe(launched.threadId)),
            );
            yield* svc.update({
              threadId: launched.threadId,
              revision: snap0.revision,
              change: { action: "regenerateFeed" },
            });
            yield* svc.tick;
            expect(seenFeedPickPrompts.at(-1)).toContain("MidFlightToken888");

            const convAfterForget = yield* Effect.promise(() => mainConvFile.read());
            const tasteAfterForget = yield* Effect.promise(() => mainTasteFile.read());
            const execAfterForget = yield* Effect.promise(() => execStore.read(launched.id));
            expect(JSON.stringify(convAfterForget)).not.toContain("MidFlightToken888");
            expect(convAfterForget.feed).toHaveLength(0);
            expect(convAfterForget.ideas).toHaveLength(0);
            expect(tasteAfterForget.feedEnrichment ?? []).toHaveLength(0);
            expect(execAfterForget.entries).toHaveLength(0);

            // 1b. Mid-flight source-handle-only Side-Chat Forget (`scopeKey: "thread:<SIDE_A>"`) aborts commit!
            yield* Effect.promise(async () => {
              await clearAllExclusions();
              await writeWorkspaceWithSide(false);
              await resetBriefAndTaste();
            });
            phaseMode = "mid_handle_forget";
            const snap0b = Option.getOrThrow(
              yield* Stream.runHead(svc.subscribe(launched.threadId)),
            );
            yield* svc.update({
              threadId: launched.threadId,
              revision: snap0b.revision,
              change: { action: "regenerateFeed" },
            });
            yield* svc.tick;
            expect(seenFeedPickPrompts.at(-1)).toContain("MidFlightToken888");
            expect((yield* Effect.promise(() => mainConvFile.read())).feed).toHaveLength(0);
            expect((yield* Effect.promise(() => mainConvFile.read())).ideas).toHaveLength(0);
            expect(
              (yield* Effect.promise(() => mainTasteFile.read())).feedEnrichment ?? [],
            ).toHaveLength(0);
            expect((yield* Effect.promise(() => execStore.read(launched.id))).entries).toHaveLength(
              0,
            );

            // 2. Mid-flight Side-Chat archive during Main Chat regenerateFeed -> zero feed/enrichment/idea/ideaExecMeta persisted!
            yield* Effect.promise(async () => {
              await clearAllExclusions();
              await writeWorkspaceWithSide(false);
              await resetBriefAndTaste();
            });
            phaseMode = "mid_archive_feed";
            const snap1 = Option.getOrThrow(
              yield* Stream.runHead(svc.subscribe(launched.threadId)),
            );
            yield* svc.update({
              threadId: launched.threadId,
              revision: snap1.revision,
              change: { action: "regenerateFeed" },
            });
            yield* svc.tick;
            expect(seenFeedPickPrompts.at(-1)).toContain("MidFlightToken888");

            const convAfterArch = yield* Effect.promise(() => mainConvFile.read());
            const tasteAfterArch = yield* Effect.promise(() => mainTasteFile.read());
            const execAfterArch = yield* Effect.promise(() => execStore.read(launched.id));
            expect(convAfterArch.feed).toHaveLength(0);
            expect(convAfterArch.ideas).toHaveLength(0);
            expect(tasteAfterArch.feedEnrichment ?? []).toHaveLength(0);
            expect(execAfterArch.entries).toHaveLength(0);

            // 3. Mid-flight Side-Chat archive during maybeSynthesizeTasteProjection -> preferencesProjection NOT persisted!
            yield* Effect.promise(async () => {
              await clearAllExclusions();
              await writeWorkspaceWithSide(false);
              await resetBriefAndTaste();
            });
            phaseMode = "mid_archive_taste";
            const snap2 = Option.getOrThrow(
              yield* Stream.runHead(svc.subscribe(launched.threadId)),
            );
            yield* svc.update({
              threadId: launched.threadId,
              revision: snap2.revision,
              change: { action: "regenerateFeed" },
            });
            yield* svc.tick;

            const tasteAfterTasteArch = yield* Effect.promise(() => mainTasteFile.read());
            expect(tasteAfterTasteArch.preferencesProjection).toBeUndefined();
            expect(tasteAfterTasteArch.feedEnrichment ?? []).toHaveLength(0);

            // 4. Mid-flight corrupt chat-pins when contributingSideThreads.size > 0 -> fails closed!
            yield* Effect.promise(async () => {
              await clearAllExclusions();
              await writeWorkspaceWithSide(false);
              await resetBriefAndTaste();
            });
            phaseMode = "mid_corrupt_pins";
            const snap3 = Option.getOrThrow(
              yield* Stream.runHead(svc.subscribe(launched.threadId)),
            );
            yield* svc.update({
              threadId: launched.threadId,
              revision: snap3.revision,
              change: { action: "regenerateFeed" },
            });
            yield* svc.tick;
            expect(seenFeedPickPrompts.at(-1)).toContain("MidFlightToken888");
            expect((yield* Effect.promise(() => mainConvFile.read())).feed).toHaveLength(0);
            expect((yield* Effect.promise(() => mainConvFile.read())).ideas).toHaveLength(0);
            expect(
              (yield* Effect.promise(() => mainTasteFile.read())).feedEnrichment ?? [],
            ).toHaveLength(0);
            expect((yield* Effect.promise(() => execStore.read(launched.id))).entries).toHaveLength(
              0,
            );
          }).pipe(Effect.provide(svcLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Round 2 Final (P3 feedResearch emoji sanitization rejects secrets, excluded text, and non-emoji ASCII/CJK while preserving valid emojis)",
    () =>
      Effect.gen(function* () {
        const bindingId = NodeCrypto.randomUUID();
        const exclusions = buildExclusionLookup(
          {
            version: 1,
            bindingId,
            exclusions: [
              makeExclusion({ scopeKey: `binding:${bindingId}`, text: "ZZZ999" }),
              makeExclusion({ scopeKey: `binding:${bindingId}`, text: "量子机密" }),
            ],
          },
          ThreadId.make("pavra-assistant-main"),
        );

        const url1 = "https://docs.example.com/emoji-1";
        const url2 = "https://docs.example.com/emoji-2";
        const url3 = "https://docs.example.com/emoji-3";

        const runner = {
          runStructuredJson: (input: {
            readonly prompt: string;
            readonly decodeOutput: (v: unknown) => Option.Option<unknown>;
          }) =>
            Effect.sync(() => {
              if (input.prompt.includes("pulse:pick")) {
                const decoded = input.decodeOutput({
                  beats: [
                    {
                      kind: "web",
                      angle: "Runtime news",
                      query: "runtime engineering updates",
                      readerLink: "brief",
                    },
                  ],
                });
                return {
                  ok: true as const,
                  value: Option.getOrThrow(decoded),
                  modelSelection: MODEL_SELECTION,
                  stepsUsed: 1,
                  toolCallsMade: 0,
                };
              }
              const decoded = input.decodeOutput({
                items: [
                  {
                    title: "Card With Real Emoji",
                    detail: "Clean engineering benchmark report.",
                    emoji: "👨‍💻",
                    whyDidISeeThis: "Matches your brief.",
                    readerLink: "brief",
                    stakeType: "inform",
                    sourceUrls: [url1],
                  },
                  {
                    title: "Card With Secret In Emoji",
                    detail: "Clean engineering summary.",
                    emoji: "sk-ant-12345678",
                    whyDidISeeThis: "Matches your brief.",
                    readerLink: "brief",
                    stakeType: "inform",
                    sourceUrls: [url2],
                  },
                  {
                    title: "Card With Excluded Token In Emoji",
                    detail: "Clean tooling release note.",
                    emoji: "ZZZ999",
                    whyDidISeeThis: "Matches your brief.",
                    readerLink: "brief",
                    stakeType: "inform",
                    sourceUrls: [url3],
                  },
                  {
                    title: "Card With Mixed CJK Smuggling In Emoji",
                    detail: "Clean compiler optimization post.",
                    emoji: "⚡ 量子机密",
                    whyDidISeeThis: "Matches your brief.",
                    readerLink: "brief",
                    stakeType: "inform",
                    sourceUrls: [url1],
                  },
                ],
              });
              return {
                ok: true as const,
                value: Option.getOrThrow(decoded),
                modelSelection: MODEL_SELECTION,
                stepsUsed: 1,
                toolCallsMade: 0,
              };
            }),
        } as unknown as PavraBackgroundRunner["Service"];

        const webResearch = PavraWebResearch.of({
          search: () =>
            Effect.succeed([
              { title: "Article 1", url: url1, snippet: "Snippet 1", publisher: "Pub 1" },
              { title: "Article 2", url: url2, snippet: "Snippet 2", publisher: "Pub 2" },
              { title: "Article 3", url: url3, snippet: "Snippet 3", publisher: "Pub 3" },
            ]),
          fetchReadableArticle: () => Effect.succeed(null),
          verifyPublicUrl: (url) =>
            Effect.succeed({
              url: new URL(url),
              addresses: [{ address: "93.184.216.34", family: 4 }],
            }),
        });

        const res = yield* runTwoStageFeedResearch({
          runner,
          webResearch,
          bindingId,
          projectId: "proj-1" as never,
          mainThreadId: ThreadId.make("pavra-assistant-main"),
          threadId: ThreadId.make("pavra-assistant-main"),
          feedBriefText: "Runtime engineering updates",
          activeGoalTitles: [],
          tasteSummary: null,
          enabledTopics: [],
          tasteThemes: [],
          priorHeadlines: [],
          originatingMessages: [],
          exclusions,
          nowIso: NOW_ISO,
          manual: true,
          maxItems: 4,
          isPaused: Effect.succeed(false),
        });

        expect(res.kind).toBe("ok");
        if (res.kind === "ok") {
          expect(res.items).toHaveLength(4);
          const enrichByTitle = new Map(
            res.items.map((item) => [
              item.title,
              res.enrichments.find((e) => e.itemId === item.id),
            ]),
          );
          expect(enrichByTitle.get("Card With Real Emoji")?.emoji).toBe("👨‍💻");
          expect(enrichByTitle.get("Card With Secret In Emoji")?.emoji).toBeUndefined();
          expect(enrichByTitle.get("Card With Excluded Token In Emoji")?.emoji).toBeUndefined();
          expect(
            enrichByTitle.get("Card With Mixed CJK Smuggling In Emoji")?.emoji,
          ).toBeUndefined();
          expect(JSON.stringify(res)).not.toContain("sk-ant-");
          expect(JSON.stringify(res)).not.toContain("ZZZ999");
          expect(JSON.stringify(res)).not.toContain("量子机密");
        }
      }),
  );

  it.effect(
    "Round 3 Sign-Off (P1 Offline JournalWriter regenerateFeed in-place replacement & journalDigest token/CJK exclusion matching)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r3-p1-offline-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));
          const sideA = sideChatThreadId(NodeCrypto.randomUUID());

          const wsStore = assistantWorkspaceStore(stateDir);
          const vStore = memoryVersionStore(stateDir);
          const mainBriefFile = feedBriefFile(stateDir, launched, launched.threadId);
          const mainConvFile = conversationFile(stateDir, launched, launched.threadId);
          const mainTasteFile = feedTasteFile(stateDir, launched, launched.threadId);

          // 1. Direct unit checks on appendDigests and appendInstructionDigests for token + CJK spans
          const baseConv = yield* Effect.promise(() => mainConvFile.read());
          const unitLookup = buildExclusionLookup(
            {
              version: 1,
              bindingId: launched.id,
              exclusions: [
                makeExclusion({ scopeKey: `binding:${launched.id}`, text: "MidFlightToken888" }),
                makeExclusion({ scopeKey: `binding:${launched.id}`, text: "量子机密" }),
              ],
            },
            launched.threadId,
          );
          const cleanExchange: Exchange = {
            request: {
              threadId: launched.threadId,
              messageId: "req-unit-1",
              text: "Let's plan weekly systems tooling improvements.",
              updatedAt: "2026-12-26T09:00:00.000Z",
            },
            answer: {
              threadId: launched.threadId,
              messageId: "ans-unit-1",
              text: "We can review local runtime profiling and weekly build stability.",
              updatedAt: "2026-12-26T09:00:05.000Z",
            },
          };
          const unitDigested = appendDigests(
            baseConv,
            [cleanExchange],
            new Map([
              [
                cleanExchange,
                {
                  index: 0,
                  note: "Remember MidFlightToken888 rollout",
                  headline: "Weekly MidFlightToken888 Engineering Update",
                  update: "Details about MidFlightToken888 performance metrics.",
                  idea: "跟踪量子机密研发节点",
                  reason: "核对量子机密交付清单。",
                },
              ],
            ]),
            "2026-12-26T09:00:05.000Z",
            NOW_ISO,
            { editorialBoundary: true, exclusions: unitLookup },
          );
          expect(unitDigested.notes).toHaveLength(0);
          expect(unitDigested.feed).toHaveLength(0);
          expect(unitDigested.ideas).toHaveLength(0);

          const unitInstr = appendInstructionDigests(
            baseConv,
            [
              {
                index: 0,
                note: "",
                headline: "Summary referencing MidFlightToken888 metrics",
                update: "Clean update body.",
                idea: "推进量子机密阶段评审",
                reason: "核对关键进度。",
              },
              {
                index: 1,
                note: "",
                headline: "Clean headline",
                update: "Body mentioning 量子机密 details.",
                idea: "Clean idea",
                reason: "Mentions MidFlightToken888 in reason.",
              },
            ],
            NOW_ISO,
            { exclusions: unitLookup },
          );
          expect(unitInstr.feed).toHaveLength(0);
          expect(unitInstr.ideas).toHaveLength(0);

          // 2. End-to-end offline JournalWriter regenerateFeed updating existing feed/idea IDs in-place
          const existingAnswerId = "ans-clean-inplace-1";
          const existingFeedId = taskKey("brief", launched.threadId, existingAnswerId);
          const existingIdeaId = taskKey("idea", launched.threadId, existingAnswerId);

          yield* Effect.promise(async () => {
            const ws = await wsStore.read(launched);
            await wsStore.write(launched, {
              ...ws,
              revision: ws.revision + 1,
              chats: [
                {
                  threadId: sideA,
                  title: "Side Research A",
                  spaceId: null,
                  archived: false,
                  updatedAt: NOW_ISO,
                },
              ],
              // Clean side saved excerpt so sideA is a contributing side chat without triggering
              // contributingSideInputs abort on MidFlightToken888 itself.
              saved: [
                {
                  text: "Weekly compiler latency profiling target",
                  source: {
                    kind: "message",
                    threadId: sideA,
                    messageId: "m-side-clean-1",
                  },
                  updatedAt: NOW_ISO,
                },
              ],
            });
            await mainConvFile.write({
              ...baseConv,
              sequence: baseConv.sequence + 1,
              processedAt: "2026-12-26T09:00:05.000Z",
              feed: [
                {
                  id: existingFeedId,
                  title: "Original Clean Brief Title",
                  detail: "Original clean brief detail.",
                  updatedAt: "2026-12-26T08:30:00.000Z",
                  reason: "conversation",
                  source: {
                    kind: "message",
                    threadId: launched.threadId,
                    messageId: "pavra-edition:orig-1",
                  },
                },
              ],
              ideas: [
                {
                  id: existingIdeaId,
                  title: "Original Clean Idea Title",
                  detail: "Original clean idea detail.",
                  updatedAt: "2026-12-26T08:30:00.000Z",
                  reason: "followUp",
                  source: {
                    kind: "message",
                    threadId: launched.threadId,
                    messageId: "pavra-edition:orig-1",
                  },
                },
              ],
            });
          });

          const resetBrief = async () => {
            await mainBriefFile.write({
              version: 1,
              bindingId: launched.id,
              threadId: launched.threadId,
              text: "Focus on compiler tooling and release quality.",
              updatedAt: "2026-12-25T00:00:00.000Z" as IsoDateTime,
              lastAttemptAt: null,
              lastGeneratedAt: null,
              lastResult: null,
              cooldownUntil: null,
              lastScheduledSlot: null,
            });
          };
          yield* Effect.promise(resetBrief);

          const clearAllExclusions = async () => {
            await vStore.writeExclusions({ version: 1, bindingId: launched.id, exclusions: [] });
            await NodeFSP.rm(memoryStatePaths(stateDir, launched.id).sideExclusionsFile, {
              force: true,
            });
          };

          let writerMode: "mid_side_token" | "mid_main_cjk" | "clean_update" = "mid_side_token";
          let writerInvocations = 0;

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
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: launched,
                    projectId: launched.projectId,
                    archived: false,
                    threadId: tid,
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
                      saved: ws.saved,
                      goals: ws.goals,
                    })),
                  ),
                updateWorkspace: () => Effect.void,
                commitPage: () => Effect.succeed(true),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraTaskEngine, {
                subscribe: () => Stream.make([]),
              } as unknown as PavraTaskEngine["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getTimelinePage: (tid: ThreadId) =>
                  Effect.succeed({
                    items:
                      tid === launched.threadId
                        ? [
                            {
                              visibility: "local",
                              sourceThreadId: tid,
                              item: {
                                type: "user_message",
                                threadId: tid,
                                runId: "run-inplace-1",
                                messageId: "req-clean-inplace-1",
                                createdBy: "user",
                                text: "Let's plan compiler benchmark automation for weekly releases.",
                                updatedAt: DateTime.makeUnsafe("2026-12-26T09:00:00.000Z"),
                              },
                            },
                            {
                              visibility: "local",
                              sourceThreadId: tid,
                              item: {
                                type: "assistant_message",
                                threadId: tid,
                                runId: "run-inplace-1",
                                messageId: existingAnswerId,
                                text: "We can run repeatable compiler benchmarks before each weekly release.",
                                streaming: false,
                                status: "completed",
                                updatedAt: DateTime.makeUnsafe("2026-12-26T09:00:05.000Z"),
                              },
                            },
                          ]
                        : [],
                    hasMore: false,
                  }),
                getShellSnapshot: () =>
                  Effect.succeed({
                    threads: [
                      {
                        id: launched.threadId,
                        projectId: launched.projectId,
                        latestRunId: "run-inplace-1",
                        activeRunId: null,
                        archivedAt: null,
                        deletedAt: null,
                        updatedAt: "2026-12-26T09:00:05.000Z",
                        lastCompletedRunAt: "2026-12-26T09:00:05.000Z",
                      },
                    ],
                    archivedThreads: [],
                  }),
                getThreadShell: () =>
                  Effect.succeed({
                    id: launched.threadId,
                    projectId: launched.projectId,
                    latestRunId: "run-inplace-1",
                    activeRunId: null,
                    archivedAt: null,
                    deletedAt: null,
                    updatedAt: "2026-12-26T09:00:05.000Z",
                    lastCompletedRunAt: "2026-12-26T09:00:05.000Z",
                  }),
                hasReceipt: () => Effect.succeed(false),
                sendToThread: () => Effect.void,
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () =>
                  Effect.promise(async () => {
                    writerInvocations += 1;
                    if (writerMode === "mid_side_token") {
                      await vStore.writeExclusions({
                        version: 1,
                        bindingId: launched.id,
                        exclusions: [
                          makeExclusion({
                            scopeKey: `thread:${sideA}`,
                            text: "MidFlightToken888",
                          }),
                        ],
                      });
                      return [
                        {
                          index: 0,
                          note: "",
                          headline: "Replaced MidFlightToken888 Compiler Brief",
                          update: "Updated details referencing MidFlightToken888 benchmarks.",
                          idea: "Review MidFlightToken888 rollout",
                          reason: "Check MidFlightToken888 benchmark regressions.",
                        },
                      ];
                    }
                    if (writerMode === "mid_main_cjk") {
                      await vStore.writeExclusions({
                        version: 1,
                        bindingId: launched.id,
                        exclusions: [
                          makeExclusion({
                            scopeKey: `binding:${launched.id}`,
                            text: "量子机密",
                          }),
                        ],
                      });
                      return [
                        {
                          index: 0,
                          note: "",
                          headline: "本周量子机密编译器进展",
                          update: "关于量子机密性能评测的最新说明。",
                          idea: "跟进量子机密验证清单",
                          reason: "核对量子机密发布前指标。",
                        },
                      ];
                    }
                    return [
                      {
                        index: 0,
                        note: "",
                        headline: "Updated Clean Compiler Brief",
                        update: "Refreshed clean weekly benchmark summary.",
                        idea: "Run clean compiler regression suite",
                        reason: "Confirm steady weekly release latency.",
                      },
                    ];
                  }),
              }),
            ),
            Layer.provide(
              Layer.succeed(SecureRandom.SecureRandom, {
                uuidV4: () => Effect.sync(() => NodeCrypto.randomUUID()),
              } as unknown as SecureRandom.SecureRandom["Service"]),
            ),
          );

          yield* Effect.gen(function* () {
            const svc = yield* PavraJournalService.PavraJournalService;

            // 2a. Mid-flight side-chat token exclusion (`MidFlightToken888`) during in-place offline regenerateFeed
            writerMode = "mid_side_token";
            const snap0 = Option.getOrThrow(
              yield* Stream.runHead(svc.subscribe(launched.threadId)),
            );
            yield* svc.update({
              threadId: launched.threadId,
              revision: snap0.revision,
              change: { action: "regenerateFeed" },
            });
            yield* svc.tick;
            expect(writerInvocations).toBe(1);

            const convAfterSideToken = yield* Effect.promise(() => mainConvFile.read());
            const tasteAfterSideToken = yield* Effect.promise(() => mainTasteFile.read());
            expect(JSON.stringify(convAfterSideToken)).not.toContain("MidFlightToken888");
            expect(JSON.stringify(tasteAfterSideToken)).not.toContain("MidFlightToken888");
            expect(convAfterSideToken.feed.find((f) => f.id === existingFeedId)?.title).toBe(
              "Original Clean Brief Title",
            );
            expect(convAfterSideToken.ideas.find((i) => i.id === existingIdeaId)?.title).toBe(
              "Original Clean Idea Title",
            );

            // 2b. Mid-flight main CJK exclusion (`量子机密`) during in-place offline regenerateFeed
            yield* Effect.promise(async () => {
              await clearAllExclusions();
              await resetBrief();
            });
            writerMode = "mid_main_cjk";
            const snap1 = Option.getOrThrow(
              yield* Stream.runHead(svc.subscribe(launched.threadId)),
            );
            yield* svc.update({
              threadId: launched.threadId,
              revision: snap1.revision,
              change: { action: "regenerateFeed" },
            });
            yield* svc.tick;
            expect(writerInvocations).toBe(2);

            const convAfterMainCjk = yield* Effect.promise(() => mainConvFile.read());
            const tasteAfterMainCjk = yield* Effect.promise(() => mainTasteFile.read());
            expect(JSON.stringify(convAfterMainCjk)).not.toContain("量子机密");
            expect(JSON.stringify(tasteAfterMainCjk)).not.toContain("量子机密");
            expect(convAfterMainCjk.feed.find((f) => f.id === existingFeedId)?.title).toBe(
              "Original Clean Brief Title",
            );
            expect(convAfterMainCjk.ideas.find((i) => i.id === existingIdeaId)?.title).toBe(
              "Original Clean Idea Title",
            );

            // 2c. Clean offline regenerateFeed DOES update those exact feed & idea IDs in-place
            yield* Effect.promise(async () => {
              await clearAllExclusions();
              await resetBrief();
            });
            writerMode = "clean_update";
            const snap2 = Option.getOrThrow(
              yield* Stream.runHead(svc.subscribe(launched.threadId)),
            );
            yield* svc.update({
              threadId: launched.threadId,
              revision: snap2.revision,
              change: { action: "regenerateFeed" },
            });
            yield* svc.tick;
            expect(writerInvocations).toBe(3);

            const convAfterClean = yield* Effect.promise(() => mainConvFile.read());
            expect(convAfterClean.feed.find((f) => f.id === existingFeedId)?.title).toBe(
              "Updated Clean Compiler Brief",
            );
            expect(convAfterClean.ideas.find((i) => i.id === existingIdeaId)?.title).toBe(
              "Run clean compiler regression suite",
            );
          }).pipe(Effect.provide(svcLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Round 3 Sign-Off (P2 Mid-flight side-chat content-only Forget of contributing side goal / saved excerpt aborts paraphrased pulse:research & ideas without burning lastScheduledSlot)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // Set TestClock to 10:00 local time so scheduled waking slots are active in any timezone.
          const wakingLocalMs = DateTime.toEpochMillis(
            DateTime.setParts(
              DateTime.makeZonedUnsafe(NOW_ISO, { timeZone: DateTime.zoneMakeLocal() }),
              { hour: 10, minute: 0, second: 0, millisecond: 0 },
            ),
          );
          yield* TestClock.setTime(wakingLocalMs);

          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r3-p2-paraphrase-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));
          const sideA = sideChatThreadId(NodeCrypto.randomUUID());

          const wsStore = assistantWorkspaceStore(stateDir);
          const vStore = memoryVersionStore(stateDir);
          const mainBriefFile = feedBriefFile(stateDir, launched, launched.threadId);
          const mainTasteFile = feedTasteFile(stateDir, launched, launched.threadId);
          const mainConvFile = conversationFile(stateDir, launched, launched.threadId);
          const execStore = ideaExecutionsStore(stateDir);

          const writeSideWorkspace = async (mode: "both" | "saved_only" | "goal_only") => {
            const cur = await wsStore.read(launched);
            await wsStore.write(launched, {
              ...cur,
              revision: cur.revision + 1,
              chats: [
                {
                  threadId: sideA,
                  title: "Side Strategy A",
                  spaceId: null,
                  archived: false,
                  updatedAt: NOW_ISO,
                },
              ],
              saved:
                mode === "goal_only"
                  ? []
                  : [
                      {
                        text: "Prepare SecretSideProject888 migration rollout plan",
                        source: {
                          kind: "message",
                          threadId: sideA,
                          messageId: "m-side-saved-secret-888",
                        },
                        updatedAt: NOW_ISO,
                      },
                    ],
              goals:
                mode === "saved_only"
                  ? []
                  : [
                      {
                        id: NodeCrypto.randomUUID(),
                        title: "Deliver SecretSideProject888 Milestone",
                        detail: "Coordinate migration cutover notes.",
                        spaceId: null,
                        completed: false,
                        source: {
                          kind: "message",
                          threadId: sideA,
                          messageId: "m-side-goal-secret-888",
                        },
                        updatedAt: NOW_ISO,
                      },
                    ],
            });
          };

          const resetState = async (mode: "both" | "saved_only" | "goal_only") => {
            await vStore.writeExclusions({ version: 1, bindingId: launched.id, exclusions: [] });
            await NodeFSP.rm(memoryStatePaths(stateDir, launched.id).sideExclusionsFile, {
              force: true,
            });
            await writeSideWorkspace(mode);
            await mainBriefFile.write({
              version: 1,
              bindingId: launched.id,
              threadId: launched.threadId,
              text: "Focus on engineering migration strategy.",
              updatedAt: "2026-12-25T00:00:00.000Z" as IsoDateTime,
              lastAttemptAt: null,
              lastGeneratedAt: null,
              lastResult: null,
              cooldownUntil: null,
              lastScheduledSlot: null,
            });
            await mainTasteFile.write(defaultFeedTaste(launched.id, launched.threadId));
          };

          const verifiedUrl = "https://docs.example.com/migration-playbook";
          const seenPrompts: string[] = [];

          const fakeRunner = {
            runStructuredJson: (input: {
              readonly prompt: string;
              readonly objective: string;
              readonly decodeOutput: (v: unknown) => Option.Option<unknown>;
            }) =>
              Effect.promise(async () => {
                if (input.prompt.includes("pulse:pick")) {
                  seenPrompts.push(input.prompt);
                  const decoded = input.decodeOutput({
                    beats: [
                      {
                        kind: "web",
                        angle: "Migration rollout strategies",
                        query: "engineering migration rollout strategies",
                        readerLink: "goal",
                      },
                    ],
                  });
                  return {
                    ok: true as const,
                    value: Option.getOrThrow(decoded),
                    modelSelection: MODEL_SELECTION,
                    stepsUsed: 1,
                    toolCallsMade: 0,
                  };
                }
                if (input.prompt.includes("pulse:research")) {
                  // Content-only Side-Chat Forget (`scopeKey: "thread:<sideA>"`, NO sourceHandleHash!)
                  await vStore.writeExclusions({
                    version: 1,
                    bindingId: launched.id,
                    exclusions: [
                      makeExclusion({
                        scopeKey: `thread:${sideA}`,
                        text: "SecretSideProject888",
                      }),
                    ],
                  });
                  // Return COMPLETELY PARAPHRASED cards (no literal "SecretSideProject888" token!)
                  const decoded = input.decodeOutput({
                    items: [
                      {
                        title: "Phased Cutover Playbook for Weekly Rollouts",
                        detail: "Checklist for staged service migrations and rollback readiness.",
                        kicker: "Migration",
                        emoji: "🧭",
                        whyDidISeeThis: "Aligns with your active migration focus.",
                        readerLink: "goal",
                        stakeType: "decide",
                        sourceUrls: [verifiedUrl],
                      },
                    ],
                  });
                  return {
                    ok: true as const,
                    value: Option.getOrThrow(decoded),
                    modelSelection: MODEL_SELECTION,
                    stepsUsed: 1,
                    toolCallsMade: 0,
                  };
                }
                // Scored Ideas discovery — also paraphrased without literal "SecretSideProject888"
                seenPrompts.push(input.prompt);
                const decoded = input.decodeOutput({
                  ideas: [
                    {
                      title: "Draft Staged Cutover Verification Checklist",
                      detail: "Outline pre-cutover validation steps and rollback gates.",
                      domain: "work",
                      lane: "exploit",
                      scores: {
                        relevance: 9,
                        novelty: 7,
                        feasibility: 9,
                        value: 8.5,
                        composite: 8.5,
                      },
                      actionPlan: {
                        target: "goal",
                        title: "Staged Cutover Checklist",
                      },
                    },
                  ],
                });
                return {
                  ok: true as const,
                  value: Option.getOrThrow(decoded),
                  modelSelection: MODEL_SELECTION,
                  stepsUsed: 1,
                  toolCallsMade: 0,
                };
              }),
          } as unknown as PavraBackgroundRunner["Service"];

          const fakeWebResearch = PavraWebResearch.of({
            search: () =>
              Effect.succeed([
                {
                  title: "Migration Playbook",
                  url: verifiedUrl,
                  snippet: "Public staged migration best practices.",
                  publisher: "Docs Example",
                },
              ]),
            fetchReadableArticle: () =>
              Effect.succeed({
                url: verifiedUrl,
                title: "Migration Playbook",
                text: "Detailed public staged migration checklist and verification practices.",
                publisher: "Docs Example",
              }),
            verifyPublicUrl: (url) =>
              Effect.succeed({
                url: new URL(url),
                addresses: [{ address: "93.184.216.34", family: 4 }],
              }),
          });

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
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: launched,
                    projectId: launched.projectId,
                    archived: false,
                    threadId: tid,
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
                      saved: ws.saved,
                      goals: ws.goals,
                    })),
                  ),
                updateWorkspace: () => Effect.void,
                commitPage: () => Effect.succeed(true),
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraTaskEngine, {
                subscribe: () => Stream.make([]),
              } as unknown as PavraTaskEngine["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService, {
                getTimelinePage: () => Effect.succeed({ items: [], hasMore: false }),
                getShellSnapshot: () =>
                  Effect.succeed({
                    threads: [
                      {
                        id: launched.threadId,
                        projectId: launched.projectId,
                        latestRunId: null,
                        activeRunId: null,
                        archivedAt: null,
                        deletedAt: null,
                      },
                    ],
                    archivedThreads: [],
                  }),
                getThreadShell: () =>
                  Effect.succeed({
                    id: launched.threadId,
                    projectId: launched.projectId,
                    latestRunId: null,
                    activeRunId: null,
                    archivedAt: null,
                    deletedAt: null,
                  }),
                hasReceipt: () => Effect.succeed(false),
                sendToThread: () => Effect.void,
              } as unknown as ThreadManagementService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(JournalWriter.JournalWriter, {
                write: () => Effect.succeed(null),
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
            const svc = yield* PavraJournalService.PavraJournalService;

            // 1. Scheduled waking slot (non-manual) with contributing side goal + saved excerpt:
            //    mid-flight content-only Forget aborts paraphrased cards AND does NOT burn lastScheduledSlot!
            yield* Effect.promise(() => resetState("both"));
            yield* svc.tick;
            expect(seenPrompts.some((p) => p.includes("SecretSideProject888"))).toBe(true);
            expect((yield* Effect.promise(() => mainConvFile.read())).feed).toHaveLength(0);
            expect((yield* Effect.promise(() => mainConvFile.read())).ideas).toHaveLength(0);
            expect(
              (yield* Effect.promise(() => mainTasteFile.read())).feedEnrichment ?? [],
            ).toHaveLength(0);
            expect((yield* Effect.promise(() => execStore.read(launched.id))).entries).toHaveLength(
              0,
            );
            expect(
              (yield* Effect.promise(() => mainBriefFile.read())).lastScheduledSlot,
            ).toBeNull();

            // 2. Manual regenerateFeed with ONLY contributing side saved excerpt mentioning SecretSideProject888
            seenPrompts.length = 0;
            yield* Effect.promise(() => resetState("saved_only"));
            const snapSaved = Option.getOrThrow(
              yield* Stream.runHead(svc.subscribe(launched.threadId)),
            );
            yield* svc.update({
              threadId: launched.threadId,
              revision: snapSaved.revision,
              change: { action: "regenerateFeed" },
            });
            yield* svc.tick;
            expect(seenPrompts.some((p) => p.includes("SecretSideProject888"))).toBe(true);
            expect((yield* Effect.promise(() => mainConvFile.read())).feed).toHaveLength(0);
            expect((yield* Effect.promise(() => mainConvFile.read())).ideas).toHaveLength(0);
            expect(
              (yield* Effect.promise(() => mainTasteFile.read())).feedEnrichment ?? [],
            ).toHaveLength(0);
            expect((yield* Effect.promise(() => execStore.read(launched.id))).entries).toHaveLength(
              0,
            );

            // 3. Manual regenerateFeed with ONLY contributing side goal mentioning SecretSideProject888
            seenPrompts.length = 0;
            yield* Effect.promise(() => resetState("goal_only"));
            const snapGoal = Option.getOrThrow(
              yield* Stream.runHead(svc.subscribe(launched.threadId)),
            );
            yield* svc.update({
              threadId: launched.threadId,
              revision: snapGoal.revision,
              change: { action: "regenerateFeed" },
            });
            yield* svc.tick;
            expect(seenPrompts.some((p) => p.includes("SecretSideProject888"))).toBe(true);
            expect((yield* Effect.promise(() => mainConvFile.read())).feed).toHaveLength(0);
            expect((yield* Effect.promise(() => mainConvFile.read())).ideas).toHaveLength(0);
            expect(
              (yield* Effect.promise(() => mainTasteFile.read())).feedEnrichment ?? [],
            ).toHaveLength(0);
            expect((yield* Effect.promise(() => execStore.read(launched.id))).entries).toHaveLength(
              0,
            );
          }).pipe(Effect.provide(svcLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Round 3 Sign-Off (P3 Linked task with already-excluded omitted workerName does NOT falsely skip studyGoalNow post-LLM, while mid-flight Forget of an included workerName still skips)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r3-p3-worker-" });
          const secretsDir = yield* fs.makeTempDirectoryScoped({ prefix: "pavra-r3-p3-sec-" });
          const home = assistantHome(stateDir, "personal");
          const binding = yield* Effect.promise(home.initialize);
          const launched = { ...binding, launched: true };
          yield* Effect.promise(() => home.storeBinding(launched));

          const coordId = taskKey("coord-r3-p3");
          const remoteMachineId = taskKey("remote-r3-p3");
          const goalMain = NodeCrypto.randomUUID();
          const taskId = taskKey("linked-task-r3-p3");

          const wsStore = assistantWorkspaceStore(stateDir);
          const vStore = memoryVersionStore(stateDir);
          const bkStore = goalBookkeepingStore(stateDir);
          const ledgerStore = taskLedger(secretsDir, coordId);

          yield* Effect.promise(async () => {
            const cur = await wsStore.read(launched);
            await wsStore.write(launched, {
              ...cur,
              revision: cur.revision + 1,
              goals: [
                {
                  id: goalMain,
                  title: "Ship Compiler Regression Suite",
                  detail: "Verify cross-machine test coverage.",
                  spaceId: null,
                  completed: false,
                  source: null,
                  updatedAt: NOW_ISO,
                },
              ],
              planning: {
                pending: [],
                receipts: [],
                links: [
                  {
                    goalId: goalMain,
                    taskId,
                    title: "Run compiler regression test suite",
                    threadId: launched.threadId,
                  },
                ],
                events: [],
              },
            });
          });

          const writeLinkedTask = async (workerName: string) => {
            await ledgerStore.write({
              version: 1,
              machineId: coordId,
              inbox: [],
              outbox: [
                {
                  id: taskId,
                  text: "Run compiler regression test suite",
                  machineId: remoteMachineId,
                  status: "completed",
                  assistant: launched.threadId,
                  attempted: true,
                  returned: true,
                  direct: true,
                  workerName,
                  result: "All 42 compiler regression tests passed cleanly.",
                  updatedAt: NOW_ISO,
                },
              ],
            });
          };

          let midFlightHook: (() => Promise<void>) | null = null;
          const seenPrompts: string[] = [];

          const svcLayer = Layer.effect(
            PavraGoalBookkeepingService.PavraGoalBookkeepingService,
            PavraGoalBookkeepingService.make,
          ).pipe(
            Layer.provide(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
                secretsDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraAssistant, {
                network: {
                  role: "coordinator",
                  id: coordId,
                  name: "Spark",
                  members: [],
                  createdAt: NOW_ISO,
                },
                resolve: () => Effect.succeed(launched),
                resolvePersonalConversation: (tid: ThreadId) =>
                  Effect.succeed({
                    binding: launched,
                    projectId: launched.projectId,
                    archived: false,
                    threadId: tid,
                  }),
                updateWorkspace: () => Effect.void,
              } as unknown as PavraAssistant["Service"]),
            ),
            Layer.provide(
              Layer.succeed(PavraBackgroundRunner, {
                runStructuredJson: (input: {
                  readonly prompt: string;
                  readonly decodeOutput: (v: unknown) => Option.Option<unknown>;
                }) =>
                  Effect.promise(async () => {
                    seenPrompts.push(input.prompt);
                    if (midFlightHook) {
                      const hook = midFlightHook;
                      midFlightHook = null;
                      await hook();
                    }
                    const decoded = input.decodeOutput({
                      briefingSummary:
                        "Compiler regression suite is green across all 42 verification tests.",
                      updateSummary: "42 compiler regression tests passed cleanly.",
                      suggestions: [],
                    });
                    return {
                      ok: true as const,
                      value: Option.getOrThrow(decoded),
                      modelSelection: MODEL_SELECTION,
                      stepsUsed: 1,
                      toolCallsMade: 0,
                    };
                  }),
              } as unknown as PavraBackgroundRunner["Service"]),
            ),
          );

          yield* Effect.gen(function* () {
            const svc = yield* PavraGoalBookkeepingService.PavraGoalBookkeepingService;

            // 1. Pre-LLM excluded workerName is omitted from prompt and MUST NOT falsely skip post-LLM!
            yield* Effect.promise(async () => {
              await writeLinkedTask("ForgottenWorker777");
              await vStore.writeExclusions({
                version: 1,
                bindingId: launched.id,
                exclusions: [
                  makeExclusion({
                    scopeKey: `binding:${launched.id}`,
                    text: "ForgottenWorker777",
                  }),
                ],
              });
            });

            const entry = yield* svc.studyGoalNow(launched.threadId, goalMain);
            expect(seenPrompts.at(-1)).toContain("Run compiler regression test suite");
            expect(seenPrompts.at(-1)).not.toContain("ForgottenWorker777");
            expect(entry.briefingSummary).toContain("42 verification tests");
            const persisted = yield* Effect.promise(() => bkStore.read(launched.id));
            expect(persisted.entries.some((e) => e.goalId === goalMain)).toBe(true);

            // 2. Counter-check: an INCLUDED workerName forgotten mid-flight IS still caught post-LLM!
            yield* Effect.promise(async () => {
              await vStore.writeExclusions({ version: 1, bindingId: launched.id, exclusions: [] });
              await writeLinkedTask("IncludedWorker888");
            });
            midFlightHook = async () => {
              await vStore.writeExclusions({
                version: 1,
                bindingId: launched.id,
                exclusions: [
                  makeExclusion({
                    scopeKey: `binding:${launched.id}`,
                    text: "IncludedWorker888",
                  }),
                ],
              });
            };
            const midForgetExit = yield* svc
              .studyGoalNow(launched.threadId, goalMain)
              .pipe(Effect.exit);
            expect(seenPrompts.at(-1)).toContain("IncludedWorker888");
            expect(Exit.isFailure(midForgetExit)).toBe(true);
          }).pipe(Effect.provide(svcLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
