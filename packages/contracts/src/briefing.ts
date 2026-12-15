import type {
  PavraBriefFeedback,
  PavraBriefFeedbackKind,
  PavraBriefSignal,
  PavraJournalItem,
} from "./pavraJournal.ts";

export const PAVRA_BRIEF_FOCUS_CHARS = 240;
export const PAVRA_BRIEF_LATER_MS = 24 * 60 * 60_000;
export const PAVRA_BRIEF_READ_MAX = 128;
export const PAVRA_BRIEF_FEEDBACK_MAX = 96;
export const PAVRA_BRIEF_SIGNALS_MAX = 64;
export const PAVRA_BRIEF_READ_BATCH_MAX = 64;
export const PAVRA_BRIEF_FOCUS_PATTERN =
  /^[^\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]*$/u;

const MAX_FOCUS_TERMS = 24;
const MAX_SIGNAL_TERMS = 8;

const EN_STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "before",
  "by",
  "changed",
  "check",
  "decide",
  "discussion",
  "do",
  "failure",
  "for",
  "from",
  "has",
  "have",
  "if",
  "in",
  "into",
  "is",
  "it",
  "item",
  "its",
  "needs",
  "next",
  "no",
  "not",
  "of",
  "on",
  "or",
  "retrying",
  "review",
  "saved",
  "so",
  "step",
  "task",
  "that",
  "the",
  "this",
  "to",
  "turn",
  "up",
  "update",
  "updates",
  "was",
  "we",
  "what",
  "when",
  "will",
  "with",
  "you",
  "your",
]);

const ZH_STOPWORDS = new Set([
  "一下",
  "一步",
  "上周",
  "下一",
  "下周",
  "不是",
  "今天",
  "今日",
  "以上",
  "以及",
  "什么",
  "任务",
  "信息",
  "关于",
  "决定",
  "可以",
  "可执",
  "哪些",
  "处理",
  "如果",
  "如何",
  "完成",
  "安排",
  "尚无",
  "尚未",
  "已经",
  "当前",
  "或者",
  "把收",
  "执行",
  "提醒",
  "整理",
  "新进",
  "是否",
  "昨日",
  "昨天",
  "明日",
  "明天",
  "最新",
  "最近",
  "本月",
  "本周",
  "本次",
  "核对",
  "没有",
  "消息",
  "目前",
  "相关",
  "查看",
  "确认",
  "继续",
  "计划",
  "讨论",
  "要点",
  "还有",
  "这个",
  "这些",
  "进展",
  "进行",
  "通过",
  "通知",
  "那个",
  "那些",
  "问题",
  "需要",
  "应该",
  "使用",
  "开始",
  "失败",
  "原因",
  "重试",
  "收藏",
  "内容",
  "情况",
  "建议",
  "更新",
  "的新",
  "周末",
]);

const BOILERPLATE_PREFIXES = [
  /^核对「([^」]+)」的新进展$/u,
  /^check what changed for\s+/iu,
  /^(?:讨论要点|确认下一步)\s*[·:：]\s*/u,
  /^(?:discussion|decide what['’]s next)\s*[·:：]\s*/iu,
];

const BOILERPLATE_TITLES = new Set([
  "把收藏整理成可执行的下一步",
  "turn this saved item into a next step",
  "查看失败原因，再决定是否重试",
  "review the failure before retrying",
  "确认任务还需要哪些信息",
  "check what this task needs",
]);

function collapseSpaces(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function normalizeBriefFocus(raw: string): string | null {
  if (!PAVRA_BRIEF_FOCUS_PATTERN.test(raw)) return null;
  const normalized = raw.replace(/\r\n?/gu, "\n").trim();
  return normalized.length <= PAVRA_BRIEF_FOCUS_CHARS ? normalized : null;
}

export function parseBriefFocusTerms(focus: string): readonly string[] {
  if (!focus) return [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const part of focus.split(/[\r\n,，、;；]+/u)) {
    const term = collapseSpaces(part).toLowerCase();
    if (!term || seen.has(term)) continue;
    seen.add(term);
    terms.push(term);
    if (terms.length >= MAX_FOCUS_TERMS) break;
  }
  return terms;
}

function itemSearchText(item: PavraJournalItem, topicQuery?: string): string {
  const parts = [item.title, item.detail];
  if (item.source.kind === "news") {
    parts.push(item.source.publisher);
    if (topicQuery) parts.push(topicQuery);
  }
  return collapseSpaces(parts.filter(Boolean).join(" ")).toLowerCase();
}

export function matchesBriefFocus(
  item: PavraJournalItem,
  terms: readonly string[],
  topicQuery?: string,
): boolean {
  if (!terms.length) return false;
  const haystack = itemSearchText(item, topicQuery);
  if (!haystack) return false;
  for (const term of terms) {
    if (/^[a-z0-9]{1,2}$/u.test(term)) {
      const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(term)}(?:[^a-z0-9]|$)`, "u");
      if (pattern.test(haystack)) return true;
      continue;
    }
    if (haystack.includes(term)) return true;
  }
  return false;
}

function stripBoilerplateTitle(title: string): string {
  const cleaned = collapseSpaces(title);
  if (BOILERPLATE_TITLES.has(cleaned.toLowerCase())) return "";
  for (const pattern of BOILERPLATE_PREFIXES) {
    if (pattern.source.includes("([^」]+)")) {
      const match = pattern.exec(cleaned);
      if (match?.[1]) return match[1];
    } else if (pattern.test(cleaned)) {
      return cleaned.replace(pattern, "").trim();
    }
  }
  return cleaned;
}

function extractBriefTerms(item: PavraJournalItem, topicQuery?: string): readonly string[] {
  const parts = [stripBoilerplateTitle(item.title), item.detail];
  if (item.source.kind === "news" && topicQuery) {
    parts.push(topicQuery);
  }
  const text = collapseSpaces(parts.filter(Boolean).join(" ")).toLowerCase();
  if (!text) return [];

  const primary: string[] = [];
  const secondary: string[] = [];
  const seen = new Set<string>();
  const push = (bucket: string[], token: string) => {
    if (!token || token.length > 32 || seen.has(token)) return;
    seen.add(token);
    bucket.push(token);
  };

  for (const match of text.matchAll(/[a-z0-9][a-z0-9._+-]{1,31}/gu)) {
    const token = match[0].replace(/^[._+-]+|[._+-]+$/gu, "");
    if (token.length < 2 || EN_STOPWORDS.has(token) || /^\d+$/u.test(token)) continue;
    push(primary, token);
  }

  for (const match of text.matchAll(/\p{Script=Han}{2,}/gu)) {
    const run = match[0];
    if (run.length === 2) {
      if (!ZH_STOPWORDS.has(run)) push(primary, run);
      continue;
    }
    for (let i = 0; i <= run.length - 2; i++) {
      const bigram = run.slice(i, i + 2);
      if (!ZH_STOPWORDS.has(bigram)) push(secondary, bigram);
    }
  }

  return [...primary, ...secondary].slice(0, MAX_SIGNAL_TERMS);
}

export function isUrgentBriefItem(item: PavraJournalItem): boolean {
  return item.source.kind === "task" && (item.reason === "waiting" || item.reason === "failed");
}

function briefOriginKey(item: PavraJournalItem): string {
  switch (item.source.kind) {
    case "news":
      return "news-topic:" + item.source.topicId;
    case "task":
      return "task:" + item.source.taskId;
    case "message":
      return "message:" + item.source.threadId + ":" + item.source.messageId;
  }
}

export function buildBriefSignal(
  item: PavraJournalItem,
  kind: "irrelevant" | "repetitive",
  now: string,
  topicQuery?: string,
): PavraBriefSignal {
  const terms = extractBriefTerms(item, topicQuery);
  switch (item.source.kind) {
    case "news":
      return {
        itemId: item.id,
        kind,
        sourceKind: "news",
        reason: item.reason,
        topicId: item.source.topicId,
        publisher: collapseSpaces(item.source.publisher).toLowerCase(),
        terms,
        updatedAt: now,
      };
    case "task":
      return {
        itemId: item.id,
        kind,
        sourceKind: "task",
        reason: item.reason,
        taskId: item.source.taskId,
        terms,
        updatedAt: now,
      };
    case "message":
      return {
        itemId: item.id,
        kind,
        sourceKind: "message",
        reason: item.reason,
        messageId: item.source.messageId,
        terms,
        updatedAt: now,
      };
  }
}

function termsOverlap(itemTerms: readonly string[], signalTerms: readonly string[]): boolean {
  if (!itemTerms.length || !signalTerms.length) return false;
  const set = new Set(signalTerms);
  for (const term of itemTerms) {
    if (set.has(term)) return true;
  }
  return false;
}

export function matchesBriefSignal(
  item: PavraJournalItem,
  signal: PavraBriefSignal,
  topicQuery?: string,
): boolean {
  if (isUrgentBriefItem(item) || item.id === signal.itemId) return false;

  if (signal.sourceKind === "news" && item.source.kind === "news") {
    if (signal.topicId !== undefined && item.source.topicId === signal.topicId) return true;
    if (
      signal.publisher !== undefined &&
      collapseSpaces(item.source.publisher).toLowerCase() === signal.publisher
    )
      return true;
  }

  if (signal.sourceKind === "task" && item.source.kind === "task") {
    if (signal.taskId !== undefined && item.source.taskId === signal.taskId) return true;
  }

  if (signal.sourceKind === "message" && item.source.kind === "message") {
    if (signal.messageId !== undefined && item.source.messageId === signal.messageId) return true;
  }

  if (signal.kind === "repetitive") {
    if (item.source.kind !== signal.sourceKind) return false;
    if (item.source.kind === "message" && item.reason !== signal.reason) return false;
    return termsOverlap(extractBriefTerms(item, topicQuery), signal.terms);
  }

  return termsOverlap(extractBriefTerms(item, topicQuery), signal.terms);
}

export function activeFeedbackKind(
  entry: PavraBriefFeedback,
  nowMs: number,
): PavraBriefFeedbackKind | null {
  if (entry.kind !== "later") return entry.kind;
  if (!entry.until) return null;
  const untilMs = Date.parse(entry.until);
  return Number.isFinite(untilMs) && untilMs > nowMs ? "later" : null;
}

function normalizeDedupeText(value: string): string {
  return collapseSpaces(value)
    .toLowerCase()
    .replace(/[.,!?;:。！？；：]+$/gu, "");
}

function briefIdeaDedupeKeys(item: PavraJournalItem): readonly string[] {
  const title = normalizeDedupeText(item.title);
  const detail = normalizeDedupeText(item.detail);
  const keys = [`content:${title}\0${detail}`];
  switch (item.source.kind) {
    case "news":
      keys.push(`src:news:${item.source.topicId}:${item.source.url}`);
      break;
    case "task":
      keys.push(`src:task:${item.source.taskId}\0${title}`);
      break;
    case "message":
      keys.push(`src:msg:${item.source.threadId}:${item.source.messageId}\0${title}`);
      break;
  }
  return keys;
}

export function dedupeBriefIdeas(items: readonly PavraJournalItem[]): readonly PavraJournalItem[] {
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  const out: PavraJournalItem[] = [];
  for (const item of items) {
    if (seenIds.has(item.id)) continue;
    const keys = briefIdeaDedupeKeys(item);
    if (keys.some((key) => seenKeys.has(key))) continue;
    seenIds.add(item.id);
    for (const key of keys) seenKeys.add(key);
    out.push(item);
  }
  return out;
}

export interface RankBriefInput {
  readonly items: readonly PavraJournalItem[];
  readonly focusTerms: readonly string[];
  readonly signals: readonly PavraBriefSignal[];
  readonly topicQueries: ReadonlyMap<string, string>;
  readonly reminderIds?: ReadonlySet<string>;
}

export interface RankedBriefItems {
  readonly items: readonly PavraJournalItem[];
  readonly focused: ReadonlySet<string>;
  readonly reduced: ReadonlySet<string>;
}

export function rankBriefItems(input: RankBriefInput): RankedBriefItems {
  const { items, focusTerms, signals, topicQueries, reminderIds } = input;
  const focused = new Set<string>();
  const reduced = new Set<string>();

  const annotated = items.map((item) => {
    const topicQuery =
      item.source.kind === "news" ? topicQueries.get(item.source.topicId) : undefined;
    const urgent = isUrgentBriefItem(item);
    const reminder = reminderIds?.has(item.id) ?? false;
    const isFocused = matchesBriefFocus(item, focusTerms, topicQuery);
    const isReduced =
      !urgent && signals.some((signal) => matchesBriefSignal(item, signal, topicQuery));
    if (isFocused) focused.add(item.id);
    if (isReduced) reduced.add(item.id);

    const group = reminder
      ? 0
      : urgent
        ? 1
        : isFocused && !isReduced
          ? 2
          : isReduced && !isFocused
            ? 4
            : 3;

    return {
      item,
      group,
      updatedMs: Date.parse(item.updatedAt) || 0,
      origin: briefOriginKey(item),
      publisher:
        item.source.kind === "news"
          ? "news-pub:" + collapseSpaces(item.source.publisher).toLowerCase()
          : null,
    };
  });

  // Sort newest first within each group before counting per-source repetition so the newest
  // change from a source keeps repeatIndex = 0 while older duplicates yield to other sources.
  annotated.sort(
    (a, b) => a.group - b.group || b.updatedMs - a.updatedMs || a.item.id.localeCompare(b.item.id),
  );

  const originCounts = new Map<string, number>();
  const publisherCounts = new Map<string, number>();
  const withRepeat = annotated.map((entry) => {
    if (entry.group <= 1) return { ...entry, repeat: 0 };
    const originSeen = originCounts.get(entry.origin) ?? 0;
    originCounts.set(entry.origin, originSeen + 1);
    let repeat = originSeen;
    if (entry.publisher) {
      const pubSeen = publisherCounts.get(entry.publisher) ?? 0;
      publisherCounts.set(entry.publisher, pubSeen + 1);
      if (pubSeen > repeat) repeat = pubSeen;
    }
    return { ...entry, repeat };
  });

  withRepeat.sort(
    (a, b) =>
      a.group - b.group ||
      a.repeat - b.repeat ||
      b.updatedMs - a.updatedMs ||
      a.item.id.localeCompare(b.item.id),
  );

  return {
    items: withRepeat.map((entry) => entry.item),
    focused,
    reduced,
  };
}
