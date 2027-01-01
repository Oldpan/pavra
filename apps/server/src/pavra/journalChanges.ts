import { pavraTopicQuery, pavraNewsUrl } from "@t3tools/shared/pavra/news";
import {
  PAVRA_TOPIC_REFRESH_MS,
  PAVRA_TOPICS_MAX,
  PavraJournalPreferences,
  type PavraJournalChange,
  type PavraJournalItem,
} from "@t3tools/contracts/pavraJournal";
import * as Schema from "effect/Schema";
import {
  activeLaterIds,
  applyBriefChange,
  mergeBriefItems,
  pruneBriefing,
  type MergeBriefOptions,
} from "./briefing.ts";
import type { Conversation, Shared } from "./journalStore.ts";
import { taskKey } from "./taskLedger.ts";

const samePreferences = Schema.toEquivalence(PavraJournalPreferences);
const automaticGap = 6 * 60 * 60_000;
const mark = (rows: readonly string[], key: string, limit = 256) =>
  [key, ...rows.filter((id) => id !== key)].slice(0, limit);

const withoutNews = (id: string) => (item: PavraJournalItem) =>
  item.source.kind !== "news" || item.source.topicId !== id;

export function changeJournal(
  local: Conversation,
  common: Shared,
  change: PavraJournalChange,
  now: string,
  newId: string,
  visible: Conversation = local,
): { local: Conversation; common: Shared } | null {
  const update = (patch: Partial<Conversation>) => ({
    local: { ...local, ...patch, sequence: local.sequence + 1 },
    common,
  });
  const unchanged = { local, common };
  switch (change.action) {
    case "preferences": {
      const next = change.preferences;
      if (samePreferences(local.preferences, next)) return unchanged;
      return update({
        preferences: next,
        // Re-enabling a feature is prospective. A turn from its paused period
        // remains ineligible even if the idle scan hasn't seen that turn yet.
        ...(next.autoNotes && !local.preferences.autoNotes ? { notesAfter: now } : {}),
        ...(next.autoBriefs && !local.preferences.autoBriefs ? { briefsAfter: now } : {}),
        ...(next.importantReminders ? {} : { reminders: [] }),
        ...(next.autoBriefs ? {} : { refresh: [] }),
      });
    }
    case "share": {
      if (!local.notes.some((n) => n.id === change.noteId)) return null;
      if (common.shared.some((row) => row.summary === change.summary)) return unchanged;
      if (common.shared.length >= 40) return null;
      const entry = { id: newId, summary: change.summary, updatedAt: now };
      return {
        local,
        common: { ...common, sequence: common.sequence + 1, shared: [entry, ...common.shared] },
      };
    }
    case "unshare": {
      const shared = common.shared.filter((entry) => entry.id !== change.id);
      if (shared.length === common.shared.length) return null;
      return { local, common: { ...common, sequence: common.sequence + 1, shared } };
    }
    case "forget": {
      const notes = local.notes.filter((note) => note.id !== change.noteId);
      return notes.length === local.notes.length
        ? null
        : update({ notes, ignored: mark(local.ignored, change.noteId) });
    }
    case "dismiss": {
      const keep = (row: PavraJournalItem) => row.id !== change.itemId;
      if (!visible.feed.some((row) => !keep(row)) && !visible.ideas.some((row) => !keep(row)))
        return null;
      const briefing = pruneBriefing(local.briefing, { removeItemIds: new Set([change.itemId]) });
      return update({
        feed: local.feed.filter(keep),
        ideas: local.ideas.filter(keep),
        reminders: local.reminders.filter((id) => id !== change.itemId),
        ignored: mark(local.ignored, change.itemId),
        ...(briefing !== undefined ? { briefing } : {}),
      });
    }
    case "acknowledge":
      return visible.reminders.includes(change.itemId)
        ? update({
            reminders: local.reminders.filter((id) => id !== change.itemId),
            acknowledged: mark(local.acknowledged, change.itemId, 128),
          })
        : null;
    case "addTopic": {
      const query = pavraTopicQuery(change.query);
      if (
        !query ||
        local.topics.length >= PAVRA_TOPICS_MAX ||
        local.topics.some((topic) => topic.query.toLowerCase() === query.toLowerCase())
      )
        return null;
      return update({
        topics: [
          { id: newId, query, enabled: false, failed: false, lastCheckedAt: null },
          ...local.topics,
        ],
      });
    }
    case "enableTopic":
    case "removeTopic":
    case "refreshTopic": {
      const topic = local.topics.find((item) => item.id === change.id);
      if (!topic) return null;
      if (change.action === "refreshTopic") {
        if (!topic.enabled || !local.preferences.autoBriefs) return null;
        if (local.refresh.includes(topic.id)) return unchanged;
        if (
          topic.lastCheckedAt &&
          Date.parse(now) - Date.parse(topic.lastCheckedAt) < PAVRA_TOPIC_REFRESH_MS
        )
          return null;
        return update({ refresh: [...local.refresh, topic.id] });
      }
      if (change.action === "enableTopic" && topic.enabled === change.enabled) return unchanged;
      const enabled = change.action === "enableTopic" && change.enabled;
      const keep = withoutNews(change.id);
      const removedIds = new Set(
        [...local.feed, ...local.ideas].filter((row) => !keep(row)).map((row) => row.id),
      );
      const briefing = pruneBriefing(local.briefing, {
        removeItemIds: removedIds,
        ...(enabled ? {} : { removeTopicId: change.id }),
      });
      return update({
        topics:
          change.action === "removeTopic"
            ? local.topics.filter((row) => row.id !== topic.id)
            : local.topics.map((row) =>
                row.id === topic.id ? { ...row, enabled, failed: false } : row,
              ),
        // Enabling again after revocation requests a fresh snapshot. Keep the fetch
        // cooldown intact even though the revoked articles have been discarded.
        refresh:
          enabled && local.preferences.autoBriefs
            ? [topic.id, ...local.refresh.filter((id) => id !== topic.id)]
            : local.refresh.filter((id) => id !== topic.id),
        feed: local.feed.filter(keep),
        ideas: local.ideas.filter(keep),
        ...(briefing !== undefined ? { briefing } : {}),
      });
    }
    case "briefFocus":
    case "briefRead":
    case "briefFeedback": {
      const next = applyBriefChange(local, visible, change, now);
      if (next === null) return null;
      if (next === "unchanged") return unchanged;
      return { local: next, common };
    }
    case "setFeedBrief":
    case "regenerateFeed":
    case "visitFeed":
    case "feedReaction":
    case "deleteFeedItem":
    case "reorderFeed":
    case "ideaFeedback":
    case "activateIdea":
    case "executeIdea":
    case "resetIdeas":
    case "checkHeartbeatNow":
      return unchanged;
  }
}

export function dueTopics(local: Conversation, now: number) {
  if (!local.preferences.autoBriefs) return [];
  return local.topics.filter((topic) => {
    if (!topic.enabled) return false;
    if (!topic.lastCheckedAt) return true;
    const interval = local.refresh.includes(topic.id) ? PAVRA_TOPIC_REFRESH_MS : automaticGap;
    return now - Date.parse(topic.lastCheckedAt) >= interval;
  });
}

export function mergeItems(
  incoming: readonly PavraJournalItem[],
  existing: readonly PavraJournalItem[],
  ignored: readonly string[],
  limit: number,
  priority?: ReadonlySet<string>,
  options?: MergeBriefOptions,
): readonly PavraJournalItem[] {
  return mergeBriefItems(incoming, existing, ignored, limit, priority, options);
}

interface Article {
  readonly title: string;
  readonly url: string;
  readonly publisher: string;
  readonly publishedAt: string;
}
export function finishTopic(
  local: Conversation,
  topicId: string,
  articles: readonly Article[] | null,
  now: string,
): Conversation {
  const topic = local.topics.find((item) => item.id === topicId);
  if (!topic?.enabled || !local.preferences.autoBriefs) return local;
  const rows = (articles ?? [])
    .filter(
      (item) =>
        pavraNewsUrl(item.url) === item.url &&
        item.title.trim() &&
        item.publisher.trim() &&
        Number.isFinite(Date.parse(item.publishedAt)) &&
        Date.parse(item.publishedAt) <= Date.parse(now) + 300_000,
    )
    .slice(0, 3);
  const feed: PavraJournalItem[] = rows.map((item) => ({
    id: taskKey("article", topic.id, item.url),
    title: shorten(item.title, 120),
    detail: topic.query,
    reason: "topic",
    source: {
      kind: "news",
      topicId,
      url: item.url,
      publisher: shorten(item.publisher, 160),
      publishedAt: item.publishedAt,
    },
    updatedAt: item.publishedAt,
  }));
  const first = feed[0];
  const ideas: PavraJournalItem[] = first
    ? [
        {
          ...first,
          id: taskKey("compare", first.id),
          reason: "followUp",
          title: /[\u3400-\u9fff]/u.test(topic.query + first.title)
            ? shorten("核对「" + topic.query + "」的新进展", 120)
            : shorten("Check what changed for " + topic.query, 120),
          detail: first.title,
        },
      ]
    : [];
  const nowMs = Date.parse(now);
  const snoozed = activeLaterIds(local.briefing, nowMs);
  const keep = rows.length
    ? (item: PavraJournalItem) => withoutNews(topicId)(item) || snoozed.has(item.id)
    : () => true;
  // Repeated search results must not replace a written brief with a bare headline.
  const retain = (incoming: readonly PavraJournalItem[], previous: readonly PavraJournalItem[]) =>
    incoming.map(
      (item) =>
        previous.find((old) => old.id === item.id && old.updatedAt === item.updatedAt) ?? item,
    );
  const briefing = pruneBriefing(local.briefing, { nowMs });
  const mergeOpts = { briefing, topics: local.topics, nowMs };
  const nextFeed = mergeItems(
    retain(feed, local.feed),
    local.feed.filter(keep),
    local.ignored,
    24,
    undefined,
    mergeOpts,
  );
  return {
    ...local,
    sequence: local.sequence + 1,
    feed: nextFeed,
    ideas: mergeItems(
      retain(ideas, local.ideas),
      local.ideas.filter(keep),
      local.ignored,
      12,
      undefined,
      { ...mergeOpts, dedupeIdeas: true },
    ),
    reminders: local.reminders.filter((id) => nextFeed.some((row) => row.id === id)),
    topics: local.topics.map((row) =>
      row.id === topicId ? { ...row, lastCheckedAt: now, failed: articles === null } : row,
    ),
    refresh: local.refresh.filter((id) => id !== topicId),
    ...(briefing !== undefined ? { briefing } : {}),
  };
}

export function shorten(input: string, length: number) {
  const value = input.trim().replace(/\s+/gu, " ");
  if (value.length <= length) return value;
  const index = length - 1;
  const code = value.charCodeAt(index - 1);
  return value.slice(0, code >= 0xd800 && code <= 0xdbff ? index - 1 : index).trimEnd() + "…";
}
