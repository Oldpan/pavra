// oxlint-disable effecttsgo/node-builtin-import -- Private 0o600 sidecar for Muse Feed & Ideas reactions, deletion tombstones, custom ordering, 5-reason idea feedback, activation, Getting Started seeds, and taste projection (2.16.0 rollback-safe).
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PavraIdeaFeedbackReason,
  PavraJournalReaderLink,
  PavraJournalStakeType,
  PavraJournalVerifiedSource,
  type PavraJournalItem,
} from "@t3tools/contracts/pavraJournal";
import * as Schema from "effect/Schema";
import {
  AssistantFileError,
  type Binding,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
  workspacePaths,
} from "./assistantHome.ts";
import type { StoredIdeaExecutionEntry } from "./ideaExecutionsStore.ts";
import { stripSensitiveInput } from "./memoryRedaction.ts";
import { withBindingFeedTasteLock } from "./memoryWriteCoordinator.ts";
import { isSensitivePersonalClause } from "./journalDigest.ts";
import { taskKey } from "./taskLedger.ts";

const uuid = Schema.String.check(Schema.isUUID());
const key = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const MAX_BYTES = 128 * 1024;

const StoredIdeaFeedbackSchema = Schema.Struct({
  itemId: key,
  reason: PavraIdeaFeedbackReason,
  note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  updatedAt: IsoDateTime,
});

const StoredActivatedIdeaSchema = Schema.Struct({
  itemId: key,
  target: Schema.Literals(["chat", "goal", "space"]),
  at: IsoDateTime,
});

const EditionKindSchema = Schema.Literals(["morning", "midday", "evening", "adhoc"]);
export type FeedEditionKind = typeof EditionKindSchema.Type;

export const StoredEditorialProvenanceSchema = Schema.Struct({
  itemId: key,
  kind: Schema.Literals(["feed", "idea"]),
  requestMessageId: Schema.String.check(Schema.isMaxLength(300)),
  answerMessageId: Schema.String.check(Schema.isMaxLength(300)),
  extraMessageIds: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(300))).check(Schema.isMaxLength(12)),
  ),
});
export type StoredEditorialProvenance = typeof StoredEditorialProvenanceSchema.Type;

export const StoredFeedEnrichmentSchema = Schema.Struct({
  itemId: key,
  kicker: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
  emoji: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16))),
  category: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
  whyDidISeeThis: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(280))),
  readerLink: Schema.optionalKey(PavraJournalReaderLink),
  stakeType: Schema.optionalKey(PavraJournalStakeType),
  actBy: Schema.optionalKey(IsoDateTime),
  sources: Schema.optionalKey(
    Schema.Array(PavraJournalVerifiedSource).check(Schema.isMaxLength(6)),
  ),
});
export type StoredFeedEnrichment = typeof StoredFeedEnrichmentSchema.Type;

export const StoredPreferencesProjectionSchema = Schema.Struct({
  summary: Schema.String.check(Schema.isMaxLength(800)),
  updatedAt: IsoDateTime,
  feedbackCountAtSynthesis: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type StoredPreferencesProjection = typeof StoredPreferencesProjectionSchema.Type;

const StoredFeedTasteSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  threadId: ThreadId,
  sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  lovedIds: Schema.Array(key).check(Schema.isMaxLength(128)),
  deletedIds: Schema.Array(key).check(Schema.isMaxLength(256)),
  customOrderIds: Schema.Array(key).check(Schema.isMaxLength(48)),
  ideaFeedback: Schema.Array(StoredIdeaFeedbackSchema).check(Schema.isMaxLength(128)),
  activatedIdeas: Schema.Array(StoredActivatedIdeaSchema).check(Schema.isMaxLength(64)),
  tasteTerms: Schema.Array(Schema.String.check(Schema.isMaxLength(48))).check(
    Schema.isMaxLength(64),
  ),
  lovedTermsByItem: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        itemId: key,
        terms: Schema.Array(Schema.String.check(Schema.isMaxLength(48))).check(
          Schema.isMaxLength(8),
        ),
      }),
    ).check(Schema.isMaxLength(128)),
  ),
  gettingStartedDismissed: Schema.Boolean,
  // Dedicated onboarding lifecycle state independent of the bounded 256-item `deletedIds` list.
  onboardingDismissedSeedIds: Schema.optionalKey(Schema.Array(key).check(Schema.isMaxLength(16))),
  onboardingSeenRealIdeas: Schema.optionalKey(Schema.Boolean),
  // Tracks every Idea itemId mirrored into `local.briefing` so delete/reset purges aged-out signals too.
  mirroredIdeaFeedbackIds: Schema.optionalKey(Schema.Array(key).check(Schema.isMaxLength(256))),
  editionKinds: Schema.Array(
    Schema.Struct({
      itemId: key,
      kind: EditionKindSchema,
    }),
  ).check(Schema.isMaxLength(64)),
  // Private link from synthetic `pavra-edition:*` Feed/Idea cards back to originating message IDs
  // so Forget by originating message removes paraphrased editorial derivations too.
  editorialProvenance: Schema.optionalKey(
    Schema.Array(StoredEditorialProvenanceSchema).check(Schema.isMaxLength(64)),
  ),
  // Additive Phase 2B web-researched Feed enrichment & periodic LLM taste projection (v2.18.1-safe).
  feedEnrichment: Schema.optionalKey(
    Schema.Array(StoredFeedEnrichmentSchema).check(Schema.isMaxLength(48)),
  ),
  preferencesProjection: Schema.optionalKey(StoredPreferencesProjectionSchema),
  feedbackEventCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type StoredFeedTaste = typeof StoredFeedTasteSchema.Type;

const codec = Schema.fromJsonString(StoredFeedTasteSchema);
const decode = Schema.decodeUnknownSync(codec);
const encode = Schema.encodeSync(codec);
const invalid = () => new AssistantFileError({ message: "Invalid feed taste data." });

export function defaultFeedTaste(bindingId: string, threadId: ThreadId): StoredFeedTaste {
  return {
    version: 1,
    bindingId,
    threadId,
    sequence: 0,
    lovedIds: [],
    deletedIds: [],
    customOrderIds: [],
    ideaFeedback: [],
    activatedIdeas: [],
    tasteTerms: [],
    gettingStartedDismissed: false,
    editionKinds: [],
    updatedAt: null,
  };
}

export function feedTasteFile(stateDir: string, binding: Binding, threadId: ThreadId) {
  const { root } = workspacePaths(stateDir, binding.id);
  const journalsDir = NodePath.join(root, "journals");
  const ownerDir = NodePath.join(journalsDir, binding.id);
  const filePath = NodePath.join(ownerDir, "feed-taste-" + taskKey(threadId) + ".json");
  const initial = defaultFeedTaste(binding.id, threadId);

  const ensureDirs = async (create: boolean) => {
    for (const dir of [root, journalsDir, ownerDir]) {
      await ensureLocalDirectory(dir, create);
    }
  };

  const readUnlocked = async (): Promise<StoredFeedTaste> => {
    try {
      await ensureDirs(false);
      const raw = await readPrivateFile(filePath, { maxBytes: MAX_BYTES, privateMode: true });
      const parsed = decode(raw);
      if (parsed.bindingId !== binding.id || parsed.threadId !== threadId) throw invalid();
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return initial;
      throw invalid();
    }
  };

  const writeUnlocked = async (next: StoredFeedTaste): Promise<void> => {
    if (next.bindingId !== binding.id || next.threadId !== threadId) throw invalid();
    const raw = encode(next);
    if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) throw invalid();
    await ensureDirs(true);
    await replacePrivateFile(filePath, raw, { syncDir: true });
  };

  return {
    read(): Promise<StoredFeedTaste> {
      return withBindingFeedTasteLock(stateDir, binding.id, readUnlocked);
    },
    write(next: StoredFeedTaste): Promise<void> {
      return withBindingFeedTasteLock(stateDir, binding.id, () => writeUnlocked(next));
    },
    update(
      updater: (
        current: StoredFeedTaste,
      ) => StoredFeedTaste | null | Promise<StoredFeedTaste | null>,
    ): Promise<{ readonly changed: boolean; readonly value: StoredFeedTaste }> {
      return withBindingFeedTasteLock(stateDir, binding.id, async () => {
        const current = await readUnlocked();
        const next = await updater(current);
        if (!next || next === current) {
          return { changed: false, value: current };
        }
        await writeUnlocked(next);
        return { changed: true, value: next };
      });
    },
    remove(): Promise<void> {
      return withBindingFeedTasteLock(stateDir, binding.id, async () => {
        try {
          await NodeFSP.unlink(filePath);
        } catch (cause) {
          if (!isMissingFileError(cause)) throw cause;
        }
      });
    },
  };
}

function extractPositiveTasteTerms(text: string): readonly string[] {
  if (isSensitivePersonalClause(text)) return [];
  const clean = stripSensitiveInput(text).toLowerCase();
  if (isSensitivePersonalClause(clean)) return [];
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const match of clean.matchAll(/[a-z0-9][a-z0-9._+-]{2,28}|\p{Script=Han}{2,6}/gu)) {
    const token = match[0].trim();
    if (!token || seen.has(token) || isSensitivePersonalClause(token)) continue;
    seen.add(token);
    terms.push(token);
    if (terms.length >= 6) break;
  }
  return terms;
}

function recomputeTasteTerms(
  lovedIds: readonly string[],
  lovedTermsByItem: ReadonlyArray<{ readonly itemId: string; readonly terms: readonly string[] }>,
): readonly string[] {
  const byId = new Map(lovedTermsByItem.map((row) => [row.itemId, row.terms]));
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const id of lovedIds) {
    const itemTerms = byId.get(id);
    if (!itemTerms) continue;
    for (const t of itemTerms) {
      if (seen.has(t)) continue;
      seen.add(t);
      terms.push(t);
      if (terms.length >= 64) return terms;
    }
  }
  return terms;
}

export function applyFeedTasteUpdate(
  current: StoredFeedTaste,
  update:
    | {
        readonly action: "feedReaction";
        readonly itemId: string;
        readonly reaction: "love" | "none";
        readonly itemText?: string;
      }
    | { readonly action: "deleteFeedItem"; readonly itemId: string }
    | { readonly action: "reorderFeed"; readonly itemIds: readonly string[] }
    | {
        readonly action: "ideaFeedback";
        readonly itemId: string;
        readonly reason: PavraIdeaFeedbackReason;
        readonly note?: string | undefined;
      }
    | {
        readonly action: "activateIdea";
        readonly itemId: string;
        readonly target: "chat" | "goal" | "space";
      }
    | { readonly action: "resetIdeas" },
  nowIso: string,
): StoredFeedTaste {
  const existingLovedTerms = current.lovedTermsByItem ?? [];
  switch (update.action) {
    case "feedReaction": {
      const lovedIds =
        update.reaction === "love"
          ? [update.itemId, ...current.lovedIds.filter((id) => id !== update.itemId)].slice(0, 128)
          : current.lovedIds.filter((id) => id !== update.itemId);
      const nextLovedTerms =
        update.reaction === "love" && update.itemText
          ? [
              { itemId: update.itemId, terms: extractPositiveTasteTerms(update.itemText) },
              ...existingLovedTerms.filter((row) => row.itemId !== update.itemId),
            ].slice(0, 128)
          : existingLovedTerms.filter((row) => row.itemId !== update.itemId);
      const tasteTerms = recomputeTasteTerms(lovedIds, nextLovedTerms);
      return {
        ...current,
        sequence: current.sequence + 1,
        lovedIds,
        tasteTerms,
        lovedTermsByItem: nextLovedTerms,
        feedbackEventCount: (current.feedbackEventCount ?? 0) + 1,
        updatedAt: nowIso,
      };
    }
    case "deleteFeedItem": {
      const isSeed = isGettingStartedSeedId(current.bindingId, current.threadId, update.itemId);
      const deletedIds = isSeed
        ? current.deletedIds
        : [update.itemId, ...current.deletedIds.filter((id) => id !== update.itemId)].slice(0, 256);
      const onboardingDismissedSeedIds = isSeed
        ? [
            update.itemId,
            ...(current.onboardingDismissedSeedIds ?? []).filter((id) => id !== update.itemId),
          ].slice(0, 16)
        : current.onboardingDismissedSeedIds;
      const lovedIds = current.lovedIds.filter((id) => id !== update.itemId);
      const customOrderIds = current.customOrderIds.filter((id) => id !== update.itemId);
      const ideaFeedback = current.ideaFeedback.filter((row) => row.itemId !== update.itemId);
      const mirroredIdeaFeedbackIds = (current.mirroredIdeaFeedbackIds ?? []).filter(
        (id) => id !== update.itemId,
      );
      const editorialProvenance = current.editorialProvenance?.filter(
        (row) => row.itemId !== update.itemId,
      );
      const feedEnrichment = current.feedEnrichment?.filter((row) => row.itemId !== update.itemId);
      const nextLovedTerms = existingLovedTerms.filter((row) => row.itemId !== update.itemId);
      const tasteTerms = recomputeTasteTerms(lovedIds, nextLovedTerms);
      return {
        ...current,
        sequence: current.sequence + 1,
        deletedIds,
        ...(onboardingDismissedSeedIds !== undefined ? { onboardingDismissedSeedIds } : {}),
        lovedIds,
        customOrderIds,
        ideaFeedback,
        ...(current.mirroredIdeaFeedbackIds !== undefined ? { mirroredIdeaFeedbackIds } : {}),
        ...(editorialProvenance !== undefined ? { editorialProvenance } : {}),
        ...(feedEnrichment !== undefined ? { feedEnrichment } : {}),
        tasteTerms,
        lovedTermsByItem: nextLovedTerms,
        updatedAt: nowIso,
      };
    }
    case "reorderFeed": {
      const unique: string[] = [];
      const seen = new Set<string>();
      for (const id of update.itemIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        unique.push(id);
        if (unique.length >= 48) break;
      }
      return {
        ...current,
        sequence: current.sequence + 1,
        customOrderIds: unique,
        updatedAt: nowIso,
      };
    }
    case "ideaFeedback": {
      const cleanNote = update.note?.trim()
        ? stripSensitiveInput(update.note.trim()).slice(0, 500)
        : undefined;
      const entry = {
        itemId: update.itemId,
        reason: update.reason,
        ...(cleanNote ? { note: cleanNote } : {}),
        updatedAt: nowIso,
      };
      const ideaFeedback = [
        entry,
        ...current.ideaFeedback.filter((row) => row.itemId !== update.itemId),
      ].slice(0, 128);
      return {
        ...current,
        sequence: current.sequence + 1,
        ideaFeedback,
        feedbackEventCount: (current.feedbackEventCount ?? 0) + 1,
        updatedAt: nowIso,
      };
    }
    case "activateIdea": {
      const activatedIdeas = [
        { itemId: update.itemId, target: update.target, at: nowIso },
        ...current.activatedIdeas.filter((row) => row.itemId !== update.itemId),
      ].slice(0, 64);
      return {
        ...current,
        sequence: current.sequence + 1,
        activatedIdeas,
        updatedAt: nowIso,
      };
    }
    case "resetIdeas": {
      return {
        ...current,
        sequence: current.sequence + 1,
        ideaFeedback: [],
        activatedIdeas: [],
        gettingStartedDismissed: false,
        onboardingDismissedSeedIds: [],
        onboardingSeenRealIdeas: false,
        mirroredIdeaFeedbackIds: [],
        updatedAt: nowIso,
      };
    }
  }
}

const ONBOARDING_SEED_UPDATED_AT = "2026-01-01T00:00:00.000Z";
const GETTING_STARTED_SLUGS = ["daily-brief", "first-goal", "living-space"] as const;

export function isGettingStartedSeedId(
  bindingId: string,
  threadId: ThreadId,
  itemId: string,
): boolean {
  return GETTING_STARTED_SLUGS.some(
    (slug) => taskKey("pavra-starter-idea", bindingId, threadId, slug) === itemId,
  );
}

/**
 * Muse 16.1 zero-user-data Getting Started seed items for a fresh assistant conversation.
 * Strictly deterministic IDs AND fixed deterministic timestamp so delete tombstones permanently
 * suppress them and unrelated subscription projections never churn timestamps.
 */
export function buildGettingStartedIdeas(
  bindingId: string,
  threadId: ThreadId,
  _nowIso?: string,
): readonly PavraJournalItem[] {
  const mkId = (slug: string) => taskKey("pavra-starter-idea", bindingId, threadId, slug);
  const src = (slug: string) => ({
    kind: "message" as const,
    threadId,
    messageId: `pavra-starter:${slug}`,
  });
  return [
    {
      id: mkId("daily-brief"),
      title: "Shape your daily Feed instructions",
      detail: "Tell Pavra the topics, tone, and quiet hours you want for concise daily editions.",
      updatedAt: ONBOARDING_SEED_UPDATED_AT,
      reason: "followUp",
      source: src("daily-brief"),
      origin: "onboarding",
      domain: "Productivity",
      lane: "getting_started",
      emoji: "📰",
      featured: true,
      collectionTitle: "Start with what matters",
      collectionSubtitle: "Pick an idea to discuss, track as a goal, or turn into a Space.",
      whyDidISeeThis: "Starter suggestion for setting up your personal Feed and routines.",
      activationStatus: "idle",
    },
    {
      id: mkId("first-goal"),
      title: "Pick one goal to track steadily",
      detail: "Choose a focus area like Health, Career, or Interests and set a light check-in.",
      updatedAt: ONBOARDING_SEED_UPDATED_AT,
      reason: "followUp",
      source: src("first-goal"),
      origin: "onboarding",
      domain: "Goals",
      lane: "getting_started",
      emoji: "🎯",
      collectionTitle: "Start with what matters",
      collectionSubtitle: "Pick an idea to discuss, track as a goal, or turn into a Space.",
      whyDidISeeThis: "Starter suggestion to help you try structured goal tracking.",
      activationStatus: "idle",
    },
    {
      id: mkId("living-space"),
      title: "Build a living Space for an ongoing project",
      detail:
        "Organize plans, checklists, and notes into a calm page you can refine section by section.",
      updatedAt: ONBOARDING_SEED_UPDATED_AT,
      reason: "followUp",
      source: src("living-space"),
      origin: "onboarding",
      domain: "Spaces",
      lane: "getting_started",
      emoji: "📄",
      collectionTitle: "Start with what matters",
      collectionSubtitle: "Pick an idea to discuss, track as a goal, or turn into a Space.",
      whyDidISeeThis: "Starter suggestion introducing Spaces for long-running projects.",
      activationStatus: "idle",
    },
  ];
}

function defaultWhyCreated(item: PavraJournalItem): string {
  if (item.whyDidISeeThis) return item.whyDidISeeThis;
  if (item.source.kind === "news") {
    return `Created from your followed topic via ${item.source.publisher}.`;
  }
  switch (item.reason) {
    case "waiting":
      return "Created because a background task is waiting on your input.";
    case "failed":
      return "Created because a background task hit an error and may need review.";
    case "report":
      return "Created from a completed task report in this conversation.";
    case "saved":
      return "Created from an excerpt you saved across chats.";
    case "decision":
      return "Created from a decision or open question in your recent chat.";
    case "followUp":
      return "Created as a concrete next step from recent activity.";
    case "topic":
      return "Created from a topic you chose to follow.";
    case "conversation":
      return "Created from a recent highlight in this conversation.";
  }
}

function defaultKicker(item: PavraJournalItem): {
  readonly kicker: string;
  readonly emoji: string;
} {
  if (item.source.kind === "news")
    return { kicker: item.source.publisher.slice(0, 40), emoji: "🌐" };
  switch (item.reason) {
    case "waiting":
      return { kicker: "Needs input", emoji: "⏳" };
    case "failed":
      return { kicker: "Task issue", emoji: "⚠️" };
    case "report":
      return { kicker: "Task report", emoji: "✅" };
    case "saved":
      return { kicker: "Saved", emoji: "🔖" };
    case "decision":
      return { kicker: "Decision", emoji: "🧭" };
    case "followUp":
      return { kicker: "Next step", emoji: "✨" };
    case "topic":
      return { kicker: "Topic", emoji: "📌" };
    case "conversation":
      return { kicker: "Highlight", emoji: "💬" };
  }
}

function classifyFeedCategory(item: PavraJournalItem): string {
  if (item.category) return item.category;
  const hay = `${item.title} ${item.detail}`.toLowerCase();
  if (item.source.kind === "news") return "News";
  if (item.source.kind === "task") return "Work & Business";
  if (/(?:\b(?:ai|llm|model|agent|inference|gpu|neural|ml)\b|人工智能|大模型|推理)/u.test(hay)) {
    return "AI";
  }
  if (
    /(?:\b(?:telescope|optics|astronomy|ecology|wetland|physics|biology|science|research|quantum|space|climate|star)\b|天文|科学|研究|生态|物理|太空)/u.test(
      hay,
    )
  ) {
    return "Science & Research";
  }
  if (
    /(?:\b(?:code|dev|software|typescript|rust|python|build|deploy|tech|hardware|device|app)\b|开发|代码|软件|技术|硬件)/u.test(
      hay,
    )
  ) {
    return "Technology";
  }
  if (
    /(?:\b(?:career|work|project|business|startup|meeting|deadline|roadmap|quarter|team)\b|工作|项目|职业|会议|团队)/u.test(
      hay,
    )
  ) {
    return "Work & Business";
  }
  if (
    /(?:\b(?:health|fitness|sleep|workout|running|nutrition|wellness|diet)\b|健康|运动|睡眠|饮食)/u.test(
      hay,
    )
  ) {
    return "Health & Wellness";
  }
  if (
    /(?:\b(?:finance|budget|invest|market|stock|tax|saving|expense)\b|理财|预算|投资|财务)/u.test(
      hay,
    )
  ) {
    return "Finance";
  }
  if (
    /(?:\b(?:learn|study|book|course|hobby|stargaz|music|art|photo|travel|cook|coffee|tea)\b|学习|阅读|爱好|旅行|摄影)/u.test(
      hay,
    )
  ) {
    return "Learning & Interests";
  }
  return "Highlights";
}

function classifyIdeaTaxonomy(item: PavraJournalItem): {
  readonly domain: string;
  readonly lane: "explore" | "exploit" | "stretch";
} {
  const hay = `${item.title} ${item.detail}`.toLowerCase();
  let domain = item.domain;
  if (!domain) {
    if (/(?:\b(?:career|job|interview|resume|promotion)\b|职业|求职|晋升)/u.test(hay)) {
      domain = "career";
    } else if (
      /(?:\b(?:health|workout|run|sleep|fitness|diet|habit)\b|健康|运动|睡眠)/u.test(hay)
    ) {
      domain = "health";
    } else if (/(?:\b(?:budget|finance|invest|tax|saving|expense)\b|财务|预算|投资)/u.test(hay)) {
      domain = "finance";
    } else if (/(?:\b(?:buy|shop|compare\s+prices|purchase|gear)\b|购物|选购)/u.test(hay)) {
      domain = "shopping";
    } else if (
      /(?:\b(?:device|phone|laptop|machine|sync|connect|pair|server)\b|设备|连接|机器)/u.test(hay)
    ) {
      domain = "connect_devices";
    } else if (/(?:\b(?:smart\s+home|home\s+automation|light|thermostat)\b|智能家居)/u.test(hay)) {
      domain = "home_automation";
    } else if (
      /(?:\b(?:family|friend|gift|dinner|birthday|call\s+mom|relationship)\b|家人|朋友|聚餐)/u.test(
        hay,
      )
    ) {
      domain = "relationships";
    } else if (
      /(?:\b(?:movies?|films?|cinemas?|theaters?|theatres?|shows?|concerts?|comed(?:y|ies)|festivals?|music\s+festivals?|live\s+music|series|anime|gaming|games?|albums?)\b|电影|影院|演唱会|音乐节|剧集|综艺|动漫|游戏)/u.test(
        hay,
      )
    ) {
      domain = "entertainment";
    } else if (
      /(?:\b(?:write|video|podcast|design|music|photo|draw|create|blog)\b|写作|创作|视频|设计)/u.test(
        hay,
      )
    ) {
      domain = "creation_media";
    } else if (
      /(?:\b(?:weekend|trip|travel|stargaz|astronomy|telescope|learn|study|course|book|hobby|read)\b|学习|观星|天文|阅读|旅行|兴趣)/u.test(
        hay,
      )
    ) {
      domain = "learning_hobbies";
    } else {
      domain = "personal_productivity";
    }
  }
  const lane: "explore" | "exploit" | "stretch" =
    item.lane === "explore" || item.lane === "exploit" || item.lane === "stretch"
      ? item.lane
      : item.reason === "failed" || item.reason === "waiting" || item.reason === "saved"
        ? "exploit"
        : /(?:\b(?:try|new|experiment|stretch|challenge|ambitious|discover)\b|尝试|探索|挑战)/u.test(
              hay,
            )
          ? "stretch"
          : item.source.kind === "task"
            ? "exploit"
            : "explore";
  return { domain, lane };
}

export function projectMuseFeedAndIdeas(input: {
  readonly bindingId: string;
  readonly threadId: ThreadId;
  readonly feed: readonly PavraJournalItem[];
  readonly ideas: readonly PavraJournalItem[];
  readonly taste: StoredFeedTaste;
  readonly ignored: readonly string[];
  readonly isMainChat: boolean;
  readonly nowIso: string;
  readonly ideaExecutions?: readonly StoredIdeaExecutionEntry[] | undefined;
}): {
  readonly feed: readonly PavraJournalItem[];
  readonly ideas: readonly PavraJournalItem[];
} {
  const lovedSet = new Set(input.taste.lovedIds);
  const deletedSet = new Set([...input.taste.deletedIds, ...input.ignored]);
  const onboardingDismissedSet = new Set(input.taste.onboardingDismissedSeedIds ?? []);
  const hiddenIdeaSet = new Set(input.taste.ideaFeedback.map((fb) => fb.itemId));
  const activatedSet = new Set(input.taste.activatedIdeas.map((a) => a.itemId));
  const editionMap = new Map(input.taste.editionKinds.map((e) => [e.itemId, e.kind]));
  const enrichmentById = new Map(
    (input.taste.feedEnrichment ?? []).map((row) => [row.itemId, row] as const),
  );
  const ideaExecById = new Map(
    (input.ideaExecutions ?? [])
      .filter((row) => row.threadId === input.threadId)
      .map((row) => [row.itemId, row] as const),
  );

  const enrichItem = (item: PavraJournalItem, isIdea: boolean): PavraJournalItem => {
    const { kicker, emoji } = defaultKicker(item);
    const editionKind = item.editionKind ?? editionMap.get(item.id);
    const enrichment = !isIdea ? enrichmentById.get(item.id) : undefined;
    const ideaExec = isIdea ? ideaExecById.get(item.id) : undefined;
    const isSyntheticEdition =
      item.source.kind === "message" && item.source.messageId.startsWith("pavra-edition:");
    const origin =
      item.origin ??
      (isSyntheticEdition
        ? "edition"
        : item.source.kind === "news"
          ? "news"
          : item.source.kind === "task"
            ? "task"
            : "conversation");
    const ideaTaxonomy = isIdea ? classifyIdeaTaxonomy(item) : null;
    const resolvedDomain = ideaExec?.domain ?? ideaTaxonomy?.domain;
    const resolvedLane = ideaExec?.lane ?? ideaTaxonomy?.lane;
    const isActivated = activatedSet.has(item.id) || ideaExec?.buildStatus === "ready";
    return {
      ...item,
      kicker: enrichment?.kicker ?? item.kicker ?? kicker,
      emoji: enrichment?.emoji ?? item.emoji ?? emoji,
      whyDidISeeThis: enrichment?.whyDidISeeThis ?? defaultWhyCreated(item),
      origin,
      ...(!isIdea ? { category: enrichment?.category ?? classifyFeedCategory(item) } : {}),
      ...(enrichment?.readerLink !== undefined ? { readerLink: enrichment.readerLink } : {}),
      ...(enrichment?.stakeType !== undefined ? { stakeType: enrichment.stakeType } : {}),
      ...(enrichment?.actBy !== undefined ? { actBy: enrichment.actBy } : {}),
      ...(enrichment?.sources && enrichment.sources.length > 0
        ? { sources: enrichment.sources }
        : {}),
      ...(isIdea && resolvedDomain && resolvedLane
        ? { domain: resolvedDomain, lane: resolvedLane }
        : {}),
      ...(isIdea && ideaExec?.scores ? { scores: ideaExec.scores } : {}),
      ...(isIdea && ideaExec?.actionPlan ? { actionPlan: ideaExec.actionPlan } : {}),
      ...(isIdea && ideaExec?.buildStatus ? { buildStatus: ideaExec.buildStatus } : {}),
      ...(isIdea && ideaExec?.resultRef ? { resultRef: ideaExec.resultRef } : {}),
      ...(isIdea && ideaExec?.error ? { buildError: ideaExec.error } : {}),
      ...(editionKind ? { editionKind } : {}),
      ...(lovedSet.has(item.id) ? { loved: true } : {}),
      ...(isIdea
        ? {
            activationStatus: isActivated ? ("activated" as const) : ("idle" as const),
          }
        : {}),
    };
  };

  let feed = input.feed
    .filter((item) => !deletedSet.has(item.id))
    .map((item) => enrichItem(item, false));

  // Apply persisted custom feed ordering: newer arrivals not yet in customOrderIds stay ABOVE
  // the user-ordered block, while custom-ordered items keep their exact chosen order.
  if (input.taste.customOrderIds.length > 0 && feed.length > 1) {
    const orderRank = new Map(input.taste.customOrderIds.map((id, idx) => [id, idx]));
    const fresh: PavraJournalItem[] = [];
    const ordered: PavraJournalItem[] = [];
    for (const item of feed) {
      if (orderRank.has(item.id)) ordered.push(item);
      else fresh.push(item);
    }
    ordered.sort((a, b) => orderRank.get(a.id)! - orderRank.get(b.id)!);
    feed = [...fresh, ...ordered];
  }

  let ideasRaw = input.ideas.filter(
    (item) => !deletedSet.has(item.id) && !hiddenIdeaSet.has(item.id),
  );

  // Provide zero-user-data Muse Getting Started ideas ONLY when no real ideas have ever been
  // generated/deleted in this lifecycle (deleting the final real Idea never resurrects seeds!).
  if (
    input.isMainChat &&
    input.ideas.length === 0 &&
    !input.taste.gettingStartedDismissed &&
    !input.taste.onboardingSeenRealIdeas
  ) {
    const seeds = buildGettingStartedIdeas(input.bindingId, input.threadId).filter(
      (item) =>
        !deletedSet.has(item.id) &&
        !onboardingDismissedSet.has(item.id) &&
        !hiddenIdeaSet.has(item.id),
    );
    ideasRaw = seeds;
  }

  const ideas = ideasRaw.map((item, idx) => ({
    ...enrichItem(item, true),
    ...(idx === 0 && item.featured === undefined ? { featured: true } : {}),
  }));

  return { feed, ideas };
}

/**
 * Formats stored taste signals (Loved topics + 5-reason Idea feedback notes) for private Feed synthesis.
 * Strictly scoped to main-chat signals so side-chat content never contaminates the main Feed taste profile.
 */
export function buildTasteSignalsBlock(taste: StoredFeedTaste): string | null {
  const parts: string[] = [];
  const projectedSummary = taste.preferencesProjection?.summary?.trim();
  if (projectedSummary && !isSensitivePersonalClause(projectedSummary)) {
    parts.push(`Synthesized taste profile: ${stripSensitiveInput(projectedSummary).slice(0, 600)}`);
  }
  const safeTerms: string[] = [];
  for (const row of taste.lovedTermsByItem ?? []) {
    const joined = row.terms.join(" ");
    if (isSensitivePersonalClause(joined)) continue;
    for (const term of row.terms) {
      if (!isSensitivePersonalClause(term) && !safeTerms.includes(term)) {
        safeTerms.push(term);
      }
    }
  }
  if (safeTerms.length === 0 && taste.tasteTerms.length > 0) {
    const joined = taste.tasteTerms.join(" ");
    if (!isSensitivePersonalClause(joined)) {
      for (const term of taste.tasteTerms) {
        if (!isSensitivePersonalClause(term)) safeTerms.push(term);
      }
    }
  }
  if (safeTerms.length > 0) {
    parts.push(`Topics user loved in Feed: ${safeTerms.slice(0, 12).join(", ")}`);
  }
  const negativeNotes = taste.ideaFeedback
    .map((fb) =>
      fb.note && !isSensitivePersonalClause(fb.note) ? `${fb.reason}: ${fb.note}` : fb.reason,
    )
    .slice(0, 8);
  if (negativeNotes.length > 0) {
    parts.push(`Recent Ideas feedback to respect: ${negativeNotes.join(" | ")}`);
  }
  return parts.length > 0 ? parts.join("\n") : null;
}
