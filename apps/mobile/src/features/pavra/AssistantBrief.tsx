import * as Haptics from "expo-haptics";
import type { MenuAction } from "@react-native-menu/menu";
import IconBulb from "@tabler/icons-react-native/IconBulb";
import IconHeart from "@tabler/icons-react-native/IconHeart";
import {
  isSyntheticJournalMessageSource,
  journalDraft,
  journalGoal,
  journalItemToActivity,
  resolveJournalItemPresentation,
  type BriefingView,
} from "@t3tools/client-runtime/pavra/journal";
import { saveChange, type AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_BRIEF_FOCUS_CHARS,
  type PavraBriefFeedbackActionKind,
  type PavraBriefFeedbackKind,
  type PavraJournal,
  type PavraJournalChange,
  type PavraJournalItem,
} from "@t3tools/contracts/pavraJournal";
import { briefExplanation, pavraBriefingCopy } from "@t3tools/shared/pavra/briefingCopy";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import {
  ideaLaneLabel,
  pavraProactiveCopy,
  readerLinkLabel,
  stakeTypeLabel,
} from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import Animated, { LinearTransition, ReduceMotion } from "react-native-reanimated";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { AssistantAvatar } from "./AssistantAvatar";
import {
  BRIEF_FILTERS,
  activeItemFeedback,
  briefWhySignals,
  buildBriefFocusChange,
  buildBriefMenuActions,
  createBriefFocusDraft,
  evaluateBriefFocusDraft,
  ideaMachineWorkDraft,
  ideaSpaceDraftTitle,
  isBriefItemUnread,
  reloadBriefFocusDraft,
  safeNewsExternalUrl,
  type BriefFilter,
  type BriefFocusDraft,
  type BriefSummary,
  type BriefTabBuckets,
} from "./AssistantBrief.logic";
import { usePersonalChatTheme } from "./PersonalChatTheme";

export function briefSourceDisplayLabel(
  source: PavraJournalItem["source"],
  session: AssistantSession,
  tasks: readonly PavraTaskSummary[],
  messages: ReturnType<typeof useMessages>,
) {
  const copy = pavraWorkspaceCopy(messages);
  const taskCopy = pavraTaskCopy(messages);
  if (source.kind === "news") return source.publisher;
  if (source.kind === "task") {
    const task = tasks.find((item) => item.id === source.taskId);
    return task
      ? `${task.machineName ?? taskCopy.unknownMachine} · ${pavraTaskStatusLabel(task.status, messages)}`
      : taskCopy.tasks;
  }
  return source.threadId === session.workspace.mainThreadId
    ? session.workspace.displayName
    : (session.workspace.chats.find((chat) => chat.threadId === source.threadId)?.title ??
        copy.savedExcerpt);
}

export function openBriefItemSource(
  item: PavraJournalItem,
  session: AssistantSession,
  unavailableLabel: string,
) {
  if (item.origin === "onboarding" || isSyntheticJournalMessageSource(item.source)) return;
  const { source } = item;
  if (source.kind === "news") {
    const safeUrl = safeNewsExternalUrl(source);
    if (!safeUrl) {
      Dialog.alert(unavailableLabel);
      return;
    }
    void tryOpenExternalUrl(safeUrl, "external-link").then((opened) => {
      if (!opened) Dialog.alert(unavailableLabel);
    });
    return;
  }
  session.openSource(source, item.detail || item.title);
}

function feedbackKindLabel(
  kind: PavraBriefFeedbackKind,
  bCopy: ReturnType<typeof pavraBriefingCopy>,
) {
  switch (kind) {
    case "later":
      return bCopy.later;
    case "hide":
      return bCopy.hidden;
    case "irrelevant":
      return bCopy.irrelevant;
    case "repetitive":
      return bCopy.repetitive;
  }
}

function BriefIconAction({
  icon,
  label,
  disabled = false,
  tintClassName = "accent-foreground-secondary",
  onPress,
}: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly disabled?: boolean;
  readonly tintClassName?: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      className={cn(
        "h-11 w-10 items-center justify-center active:opacity-60",
        disabled && "opacity-40",
      )}
    >
      <SymbolView name={icon} size={20} tintColorClassName={tintClassName} />
    </Pressable>
  );
}

function BriefActionPill({
  icon,
  label,
  disabled = false,
  onPress,
}: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = usePersonalChatTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      className={cn(
        "min-h-10 max-w-full flex-row items-center gap-1.5 rounded-full border px-3 py-1.5 active:opacity-70",
        disabled && "opacity-40",
      )}
      style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
    >
      <SymbolView name={icon} size={15} tintColorClassName="accent-foreground-secondary" />
      <Text className="min-w-0 shrink font-t3-medium text-xs text-foreground">{label}</Text>
    </Pressable>
  );
}

export function BriefChangesSummary({
  summary,
  session,
  tasks,
  busy,
  busyKey,
  onOpenSource,
  onMarkItemRead,
  onMarkAllRead,
}: {
  readonly summary: BriefSummary;
  readonly session: AssistantSession;
  readonly tasks: readonly PavraTaskSummary[];
  readonly busy: boolean;
  readonly busyKey: string | null;
  readonly onOpenSource: (item: PavraJournalItem) => void;
  readonly onMarkItemRead: (itemId: string) => void;
  readonly onMarkAllRead: (itemIds: readonly string[]) => void;
}) {
  const messages = useMessages();
  const copy = pavraWorkspaceCopy(messages);
  const bCopy = pavraBriefingCopy(messages);
  const theme = usePersonalChatTheme();

  const [expanded, setExpanded] = useState(false);
  if (summary.unreadTotal === 0) {
    if (!summary.hasAnyItems) return null;
    return (
      <View className="mb-2.5 flex-row items-center gap-2 py-1">
        <SymbolView
          name="checkmark.circle"
          size={16}
          tintColorClassName="accent-foreground-muted"
        />
        <Text className="min-w-0 flex-1 text-sm text-foreground-muted">{bCopy.upToDate}</Text>
      </View>
    );
  }

  const hasHighlights = summary.highlights.length > 0;
  const counts = [
    summary.unreadFeedCount > 0 ? `${copy.feed} ${summary.unreadFeedCount}` : null,
    summary.unreadIdeasCount > 0 ? `${copy.ideas} ${summary.unreadIdeasCount}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const headerContent = (
    <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
      <View className="flex-row items-center gap-1">
        <Text className="min-w-0 shrink font-t3-medium text-sm text-foreground">
          {bCopy.changes}
        </Text>
        {hasHighlights ? (
          <SymbolView
            name={expanded ? "chevron.up" : "chevron.down"}
            size={12}
            tintColorClassName="accent-foreground-secondary"
          />
        ) : null}
      </View>
      {counts ? <Text className="text-xs text-foreground-muted tabular-nums">{counts}</Text> : null}
    </View>
  );

  return (
    <View className="mb-2 gap-2 border-b pb-2" style={{ borderColor: theme.controlBorder }}>
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        {hasHighlights ? (
          <Pressable
            onPress={() => setExpanded(!expanded)}
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            className="min-h-11 min-w-0 flex-1 justify-center active:opacity-60"
          >
            {headerContent}
          </Pressable>
        ) : (
          <View className="min-h-11 min-w-0 flex-1 justify-center">{headerContent}</View>
        )}
        <BriefIconAction
          icon="checkmark.circle"
          label={bCopy.markAllRead}
          disabled={busy || busyKey === "briefRead:all"}
          onPress={() => onMarkAllRead(summary.unreadIds)}
        />
      </View>

      {expanded && hasHighlights ? (
        <View className="gap-1">
          {summary.highlights.map((highlight) => {
            const { item } = highlight;
            const pCopy = pavraProactiveCopy(messages);
            const presentation = resolveJournalItemPresentation(item, {
              pcopy: pCopy,
              fallbackWhy: "",
            });
            const isNews = item.source.kind === "news";
            const trustedNews = !isNews || safeNewsExternalUrl(item.source) !== null;
            const canOpenHighlight = !presentation.syntheticSource && trustedNews;
            const sourceLabel = briefSourceDisplayLabel(item.source, session, tasks, messages);
            const tag = highlight.urgent
              ? bCopy.important
              : highlight.focused
                ? bCopy.focused
                : highlight.tab === "ideas"
                  ? copy.ideas
                  : null;
            const dotClassName =
              item.reason === "failed"
                ? "bg-danger-foreground"
                : highlight.urgent
                  ? "bg-warning-foreground"
                  : "bg-primary";
            return (
              <View key={item.id} className="flex-row items-start gap-1">
                <Pressable
                  accessibilityRole="button"
                  accessibilityHint={canOpenHighlight ? copy.source : undefined}
                  disabled={!canOpenHighlight}
                  onPress={() => onOpenSource(item)}
                  className={cn(
                    "min-h-11 min-w-0 flex-1 flex-row items-start gap-2.5 py-1 active:opacity-60",
                    !trustedNews && "opacity-50",
                  )}
                >
                  <View className={cn("mt-1.5 h-2 w-2 rounded-full", dotClassName)} />
                  <View className="min-w-0 flex-1 gap-0.5">
                    <Text
                      numberOfLines={2}
                      className="font-t3-medium text-sm leading-snug text-foreground"
                    >
                      {presentation.title}
                    </Text>
                    <Text numberOfLines={2} className="text-xs text-foreground-muted">
                      {[tag, sourceLabel].filter(Boolean).join(" · ")}
                    </Text>
                  </View>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${bCopy.markRead} · ${presentation.title}`}
                  accessibilityState={{ disabled: busy }}
                  disabled={busy}
                  onPress={() => onMarkItemRead(item.id)}
                  hitSlop={4}
                  className={cn(
                    "h-10 w-10 items-center justify-center active:opacity-60",
                    busy && "opacity-40",
                  )}
                >
                  <SymbolView
                    name="checkmark.circle"
                    size={18}
                    tintColorClassName="accent-foreground-muted"
                  />
                </Pressable>
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

export function BriefIdeasUnreadBar({
  unreadIds,
  busy,
  busyKey,
  onMarkAllRead,
}: {
  readonly unreadIds: readonly string[];
  readonly busy: boolean;
  readonly busyKey: string | null;
  readonly onMarkAllRead: (itemIds: readonly string[]) => void;
}) {
  const messages = useMessages();
  const copy = pavraWorkspaceCopy(messages);
  const bCopy = pavraBriefingCopy(messages);
  const theme = usePersonalChatTheme();
  if (!unreadIds.length) return null;
  return (
    <View
      className="mb-2 flex-row flex-wrap items-center justify-between gap-2 border-b pb-2"
      style={{ borderColor: theme.controlBorder }}
    >
      <View className="min-h-10 min-w-0 flex-1 flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
        <Text className="min-w-0 shrink font-t3-medium text-sm text-foreground">
          {bCopy.changes}
        </Text>
        <Text className="text-xs text-foreground-muted tabular-nums">
          {`${copy.ideas} ${unreadIds.length}`}
        </Text>
      </View>
      <BriefIconAction
        icon="checkmark.circle"
        label={bCopy.markAllRead}
        disabled={busy || busyKey === "briefRead:all"}
        onPress={() => onMarkAllRead(unreadIds)}
      />
    </View>
  );
}

export function BriefFilterStrip({
  filter,
  buckets,
  onChange,
}: {
  readonly filter: BriefFilter;
  readonly buckets: BriefTabBuckets;
  readonly onChange: (next: BriefFilter) => void;
}) {
  const bCopy = pavraBriefingCopy(useMessages());
  const theme = usePersonalChatTheme();
  const labels: Record<BriefFilter, string> = {
    all: bCopy.all,
    unread: bCopy.unread,
    later: bCopy.later,
    hidden: bCopy.hidden,
  };
  const counts: Record<BriefFilter, number> = {
    all: buckets.all.length,
    unread: buckets.unread.length,
    later: buckets.later.length,
    hidden: buckets.hidden.length,
  };

  return (
    <View className="mb-1.5 flex-row flex-wrap items-center gap-1">
      {BRIEF_FILTERS.map((key) => {
        const selected = filter === key;
        const count = counts[key];
        if (!selected && count === 0 && (key === "later" || key === "hidden")) return null;
        const showCount = (key === "later" || key === "hidden") && count > 0;
        const label = labels[key];
        return (
          <Pressable
            key={key}
            accessibilityRole="button"
            accessibilityLabel={showCount ? `${label} (${count})` : label}
            accessibilityState={{ selected }}
            hitSlop={4}
            onPress={() => onChange(key)}
            className={cn(
              "min-h-9 max-w-full flex-row items-center gap-1.5 rounded-lg border px-2.5 py-1.5 active:opacity-70",
              !selected && "border-transparent",
            )}
            style={
              selected
                ? { backgroundColor: theme.controlFill, borderColor: theme.controlBorder }
                : undefined
            }
          >
            <Text
              className={cn(
                "min-w-0 shrink text-xs",
                selected
                  ? "font-t3-semibold text-foreground"
                  : "font-t3-medium text-foreground-muted",
              )}
            >
              {label}
            </Text>
            {showCount ? (
              <Text
                className={cn(
                  "text-xs tabular-nums",
                  selected ? "font-t3-semibold text-foreground-secondary" : "text-foreground-muted",
                )}
              >
                {count}
              </Text>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

export function BriefItemRow({
  item,
  journal,
  view,
  filter,
  nowMs,
  saved,
  ideas,
  session,
  tasks,
  busy,
  whyExpanded,
  time,
  formatTime,
  canMoveUp = false,
  canMoveDown = false,
  onToggleWhy,
  onSetRead,
  onFeedback,
  onToggleLove,
  onDeleteItem,
  onMoveItem,
  onDismissIdea,
  onActivateIdea,
  onExecuteIdea,
}: {
  readonly item: PavraJournalItem;
  readonly journal: PavraJournal;
  readonly view: BriefingView;
  readonly filter: BriefFilter;
  readonly nowMs: number;
  readonly saved: boolean;
  readonly ideas: boolean;
  readonly session: AssistantSession;
  readonly tasks: readonly PavraTaskSummary[];
  readonly busy: boolean;
  readonly whyExpanded: boolean;
  readonly time: string | null;
  readonly formatTime: (iso: string) => string;
  readonly canMoveUp?: boolean;
  readonly canMoveDown?: boolean;
  readonly onToggleWhy: () => void;
  readonly onSetRead: (read: boolean) => void;
  readonly onFeedback: (kind: PavraBriefFeedbackActionKind) => void;
  readonly onToggleLove?: (love: boolean) => void;
  readonly onDeleteItem?: () => void;
  readonly onMoveItem?: (direction: "up" | "down") => void;
  readonly onDismissIdea?: () => void;
  readonly onActivateIdea?: (target: "chat" | "goal" | "space") => void;
  readonly onExecuteIdea?: (target?: "side_chat" | "goal" | "space") => void;
}) {
  const messages = useMessages();
  const copy = pavraWorkspaceCopy(messages);
  const bCopy = pavraBriefingCopy(messages);
  const pCopy = pavraProactiveCopy(messages);
  const theme = usePersonalChatTheme();
  const [whyDialogOpen, setWhyDialogOpen] = useState(false);

  const { source } = item;
  const isNews = source.kind === "news";
  const why = briefWhySignals(journal, view, item, nowMs);
  const fallbackWhy = briefExplanation(
    item,
    {
      machine:
        source.kind === "task"
          ? tasks.find((task) => task.id === source.taskId)?.machineName
          : undefined,
      topic: why.topicQuery,
      focusTerms: why.focused ? why.matchedFocusTerms : [],
      reduced: why.reduced,
    },
    messages,
  );
  const presentation = resolveJournalItemPresentation(item, { pcopy: pCopy, fallbackWhy });
  const displayItem: PavraJournalItem =
    presentation.title === item.title && presentation.detail === item.detail
      ? item
      : { ...item, title: presentation.title, detail: presentation.detail };
  const canOpenSource =
    !presentation.syntheticSource && (!isNews || safeNewsExternalUrl(source) !== null);
  const activity = journalItemToActivity(displayItem, saved);
  const canSave = activity !== null && !presentation.syntheticSource;
  const canLove = !ideas && onToggleLove !== undefined;
  const isLoved = item.loved === true;
  const canDiscuss = Boolean(session.draft || activity);
  const label = briefSourceDisplayLabel(source, session, tasks, messages);
  const kickerBadge = presentation.kicker;
  const editionBadge =
    item.editionKind === "morning"
      ? pCopy.editionMorning
      : item.editionKind === "midday"
        ? pCopy.editionMidday
        : item.editionKind === "evening"
          ? pCopy.editionEvening
          : item.editionKind === "adhoc"
            ? pCopy.editionAdhoc
            : null;
  const executableEnabled =
    ideas && session.executableIdeasSupported === true && onExecuteIdea !== undefined;
  const laneBadge = ideas ? ideaLaneLabel(item.lane, pCopy) : null;
  const verifiedSources = (item.sources ?? []).filter((src) => /^https:\/\//u.test(src.url));
  const showInlineWhy =
    !ideas &&
    (verifiedSources.length > 0 || item.readerLink !== undefined || item.stakeType !== undefined) &&
    presentation.whyText.trim().length > 0;

  const openExecutionResult = () => {
    const ref = item.resultRef;
    if (!ref) return;
    if (ref.kind === "side_chat") {
      session.openChat(ref.threadId);
    } else if (ref.kind === "goal") {
      session.openGoal?.(ref.goalId);
    } else {
      session.openSpace(ref.spaceId);
    }
  };

  const isUnread = isBriefItemUnread(journal, view, item.id);
  const activeFeedback = activeItemFeedback(journal.briefing, item.id, nowMs);
  const inRecoveryView = filter === "later" || filter === "hidden";
  const workDraft = ideas && session.openWork ? ideaMachineWorkDraft(displayItem) : null;
  const canReviewWork =
    ideas &&
    Boolean(session.openWork) &&
    ((item.reason === "followUp" && source.kind === "task") || workDraft !== null);

  const openSource = () => {
    if (!canOpenSource) return;
    openBriefItemSource(displayItem, session, copy.unavailable);
  };

  const toggleSave = () => {
    void Haptics.selectionAsync();
    if (activity && !presentation.syntheticSource) {
      void session.save(saveChange(activity.source, activity.text, saved));
    }
  };

  const discuss = () => {
    if (session.draft) {
      if (session.draft(journalDraft(copy.discussPrompt, displayItem)) !== false) {
        if (ideas && onActivateIdea) onActivateIdea("chat");
      }
      return;
    }
    if (activity) {
      session.discuss(activity);
      if (ideas && onActivateIdea) onActivateIdea("chat");
    }
  };

  const createGoal = () =>
    session.edit(
      journalGoal(displayItem, saved, {
        prefillIdea: ideas,
        ...(ideas && onActivateIdea ? { onSaved: () => onActivateIdea("goal") } : {}),
      }),
    );
  const createSpace = () =>
    session.edit({
      type: "space",
      draftTitle: ideaSpaceDraftTitle(displayItem),
      ...(ideas && onActivateIdea ? { onSaved: () => onActivateIdea("space") } : {}),
    });
  const sendToMachine = () => {
    if (!session.openWork) return;
    if (item.reason === "followUp" && source.kind === "task") {
      openSource();
      return;
    }
    if (workDraft) session.openWork({ text: workDraft });
  };

  const menuActions: MenuAction[] = buildBriefMenuActions({
    ideas,
    canReviewWork,
    canSaveExcerpt: canLove && canSave,
    canMoveUp: !ideas && !inRecoveryView && canMoveUp && onMoveItem !== undefined,
    canMoveDown: !ideas && !inRecoveryView && canMoveDown && onMoveItem !== undefined,
    canDelete: !ideas && onDeleteItem !== undefined,
    isUnread,
    whyExpanded: whyDialogOpen || whyExpanded,
    activeFeedback,
    busy,
    labels: {
      newGoal: copy.newGoal,
      createSpace: bCopy.createSpace,
      sendToMachine: bCopy.sendToMachine,
      saveExcerpt: saved ? copy.unlike : copy.saveExcerpt,
      why: pCopy.whyCreatedMenu,
      markRead: bCopy.markRead,
      markUnread: bCopy.markUnread,
      moveUp: pCopy.moveUp,
      moveDown: pCopy.moveDown,
      undo: bCopy.undo,
      later: bCopy.later,
      irrelevant: bCopy.irrelevant,
      repetitive: bCopy.repetitive,
      hide: bCopy.hide,
      delete: pCopy.deletePost,
    },
  }).map((spec) => ({
    id: spec.id,
    title: spec.title,
    image: spec.image,
    ...(spec.checked ? { state: "on" as const } : {}),
    ...(spec.disabled || spec.destructive
      ? {
          attributes: {
            ...(spec.disabled ? { disabled: true } : {}),
            ...(spec.destructive ? { destructive: true } : {}),
          },
        }
      : {}),
  }));

  const handleMenuAction = (event: string) => {
    if (event === "createGoal") {
      createGoal();
      return;
    }
    if (event === "createSpace") {
      createSpace();
      return;
    }
    if (event === "sendToMachine") {
      sendToMachine();
      return;
    }
    if (event === "saveExcerpt") {
      toggleSave();
      return;
    }
    if (event === "why") {
      setWhyDialogOpen(true);
      return;
    }
    if (busy) return;
    if (event === "moveUp") {
      onMoveItem?.("up");
      return;
    }
    if (event === "moveDown") {
      onMoveItem?.("down");
      return;
    }
    if (event === "delete") {
      onDeleteItem?.();
      return;
    }
    if (event === "markRead") {
      onSetRead(true);
      return;
    }
    if (event === "markUnread") {
      onSetRead(false);
      return;
    }
    if (
      event === "undo" ||
      event === "later" ||
      event === "irrelevant" ||
      event === "repetitive" ||
      event === "hide"
    ) {
      onFeedback(event);
    }
  };

  const statusTag = activeFeedback
    ? { text: feedbackKindLabel(activeFeedback.kind, bCopy), tone: "text-foreground-muted" }
    : why.reminder || why.urgent
      ? {
          text: bCopy.important,
          tone: item.reason === "failed" ? "text-danger-foreground" : "text-warning-foreground",
        }
      : why.focused
        ? { text: bCopy.focused, tone: "text-primary-text" }
        : why.reduced
          ? { text: bCopy.reduced, tone: "text-foreground-muted" }
          : null;

  const whyDetails: { readonly key: string; readonly text: string }[] = [
    { key: "why", text: presentation.whyText },
  ];
  if (why.feedbackKind) {
    const fbText = feedbackKindLabel(why.feedbackKind, bCopy);
    const untilText = why.feedbackUntil ? formatTime(why.feedbackUntil) : null;
    whyDetails.push({ key: "feedback", text: untilText ? `${fbText} · ${untilText}` : fbText });
  }

  return (
    <Animated.View
      layout={LinearTransition.duration(180).reduceMotion(ReduceMotion.System)}
      className="mb-2.5 rounded-2xl border px-3.5 pt-3.5 pb-2"
      style={{
        backgroundColor: theme.assistantBubble,
        borderColor: theme.assistantBubbleBorder,
      }}
    >
      {kickerBadge ||
      editionBadge ||
      item.featured ||
      item.activationStatus === "activated" ||
      (!ideas && (item.stakeType || item.readerLink || item.actBy)) ||
      (ideas && (laneBadge || item.scores)) ? (
        <View className="mb-1.5 flex-row flex-wrap items-center gap-1.5">
          {kickerBadge ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="font-t3-medium text-2xs text-foreground-secondary">
                {kickerBadge}
              </Text>
            </View>
          ) : null}
          {!ideas && item.stakeType ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text
                className={cn(
                  "font-t3-semibold text-2xs",
                  item.stakeType === "act"
                    ? "text-warning-foreground"
                    : item.stakeType === "decide"
                      ? "text-primary-text"
                      : "text-foreground-secondary",
                )}
              >
                {stakeTypeLabel(item.stakeType, pCopy)}
              </Text>
            </View>
          ) : null}
          {!ideas && item.actBy ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="font-t3-medium text-2xs text-warning-foreground">
                {`${pCopy.actByLabel}: ${formatTime(item.actBy)}`}
              </Text>
            </View>
          ) : null}
          {!ideas && item.readerLink ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="font-t3-medium text-2xs text-foreground-muted">
                {readerLinkLabel(item.readerLink, pCopy)}
              </Text>
            </View>
          ) : null}
          {editionBadge && editionBadge !== kickerBadge ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="font-t3-medium text-2xs text-foreground-secondary">
                {editionBadge}
              </Text>
            </View>
          ) : null}
          {ideas && item.featured ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="font-t3-semibold text-2xs text-primary-text">
                {pCopy.ideasFeatured}
              </Text>
            </View>
          ) : null}
          {ideas && laneBadge ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="font-t3-medium text-2xs text-foreground-secondary">{laneBadge}</Text>
            </View>
          ) : null}
          {ideas && item.scores ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="font-t3-medium text-2xs text-foreground-secondary tabular-nums">
                {`${pCopy.ideaScoreLabel} ${item.scores.composite.toFixed(1)}/10`}
              </Text>
            </View>
          ) : null}
          {ideas && item.activationStatus === "activated" ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="font-t3-medium text-2xs text-adaptive-emerald-600-400">
                {pCopy.activatedBadge}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={isUnread ? `${displayItem.title} · ${bCopy.unread}` : displayItem.title}
        accessibilityHint={canOpenSource ? copy.source : undefined}
        disabled={!canOpenSource}
        onPress={openSource}
        className="flex-row items-start gap-2 active:opacity-60"
      >
        {isUnread && !inRecoveryView && !presentation.syntheticSource ? (
          <View className="mt-2 h-2 w-2 shrink-0 rounded-full bg-primary" />
        ) : null}
        <Text
          className={cn(
            "min-w-0 flex-1 leading-snug",
            ideas ? "text-lg" : "text-base",
            isUnread && !inRecoveryView && !presentation.syntheticSource
              ? "font-t3-semibold text-foreground"
              : "font-t3-medium text-foreground",
          )}
          numberOfLines={3}
          textBreakStrategy="balanced"
        >
          {item.emoji ? `${item.emoji} ${displayItem.title}` : displayItem.title}
        </Text>
      </Pressable>

      <View className="mt-1.5 flex-row flex-wrap items-center gap-x-1.5 gap-y-1">
        <View className="max-w-full flex-row items-center gap-1.5">
          {isNews ? (
            <SymbolView name="globe" size={14} tintColorClassName="accent-foreground-muted" />
          ) : source.kind === "task" ? (
            <SymbolView name="server.rack" size={14} tintColorClassName="accent-foreground-muted" />
          ) : ideas ? (
            <IconBulb color={theme.secondary} size={15} />
          ) : (
            <AssistantAvatar size={20} />
          )}
          <Text
            numberOfLines={2}
            className="min-w-0 shrink text-xs font-t3-medium text-foreground-secondary"
          >
            {label}
          </Text>
        </View>
        {time ? (
          <>
            <Text accessible={false} className="text-xs text-foreground-muted">
              ·
            </Text>
            <Text className="text-xs text-foreground-muted tabular-nums">{time}</Text>
          </>
        ) : null}
        {statusTag ? (
          <Text className={cn("text-xs font-t3-medium", statusTag.tone)}>{statusTag.text}</Text>
        ) : null}
      </View>

      {whyExpanded ? (
        <View
          className="mt-2 gap-1 border-l-2 py-0.5 pl-2.5"
          style={{ borderColor: theme.controlBorder }}
        >
          <View className="flex-row items-center justify-between gap-2">
            <Text className="min-w-0 flex-1 font-t3-semibold text-xs text-foreground-secondary">
              {bCopy.why}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={copy.close}
              hitSlop={8}
              onPress={onToggleWhy}
              className="h-7 w-7 items-center justify-center active:opacity-60"
            >
              <SymbolView name="xmark" size={14} tintColorClassName="accent-foreground-muted" />
            </Pressable>
          </View>
          {whyDetails.map((entry) => (
            <Text key={entry.key} className="text-xs leading-relaxed text-foreground-muted">
              {entry.text}
            </Text>
          ))}
          {canOpenSource ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={copy.source}
              onPress={openSource}
              hitSlop={6}
              className="mt-0.5 flex-row items-center gap-1 self-start py-0.5 active:opacity-60"
            >
              {isNews ? (
                <SymbolView name="safari" size={13} tintColorClassName="accent-foreground-muted" />
              ) : null}
              <Text className="font-t3-medium text-xs text-foreground-secondary">
                {copy.source}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {displayItem.detail.trim() ? (
        <Pressable
          accessibilityRole="button"
          accessibilityHint={canOpenSource ? copy.source : undefined}
          disabled={!canOpenSource}
          onPress={openSource}
          className="mt-1.5 active:opacity-60"
        >
          <Text
            className="text-base leading-relaxed text-foreground-secondary"
            numberOfLines={ideas ? 4 : 6}
          >
            {displayItem.detail}
          </Text>
        </Pressable>
      ) : null}

      {showInlineWhy ? (
        <Text className="mt-1.5 text-xs leading-relaxed text-foreground-muted">
          {presentation.whyText}
        </Text>
      ) : null}

      {!ideas && verifiedSources.length > 0 ? (
        <View className="mt-2 flex-row flex-wrap items-center gap-1.5">
          <Text className="text-2xs font-t3-medium text-foreground-muted">
            {`${pCopy.verifiedSourcesLabel}:`}
          </Text>
          {verifiedSources.map((src) => (
            <Pressable
              key={src.url}
              accessibilityRole="link"
              onPress={() => {
                void tryOpenExternalUrl(src.url, "external-link").then((opened) => {
                  if (!opened) Dialog.alert(copy.unavailable);
                });
              }}
              className="max-w-full flex-row items-center gap-1 rounded-full border px-2 py-0.5 active:opacity-70"
              style={{ borderColor: theme.controlBorder, backgroundColor: theme.controlFill }}
            >
              <SymbolView name="safari" size={11} tintColorClassName="accent-foreground-muted" />
              <Text numberOfLines={1} className="shrink text-2xs text-foreground-secondary">
                {src.publisher ? `${src.publisher}: ${src.title}` : src.title}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {executableEnabled && item.buildStatus === "failed" ? (
        <Text accessibilityRole="alert" className="mt-1.5 text-xs text-danger-foreground">
          {item.buildError ?? pCopy.ideaBuildFailed}
        </Text>
      ) : null}

      <View className="mt-1.5 flex-row flex-wrap items-center gap-x-1 gap-y-1">
        {inRecoveryView ? (
          <>
            <View className="mr-auto flex-row flex-wrap items-center gap-1.5">
              <BriefActionPill
                icon="arrow.uturn.backward"
                label={bCopy.undo}
                disabled={busy}
                onPress={() => onFeedback("undo")}
              />
              {filter === "later" ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={copy.discuss}
                  disabled={!canDiscuss}
                  onPress={discuss}
                  hitSlop={4}
                  className={cn(
                    "min-h-10 flex-row items-center gap-1.5 px-2 active:opacity-60",
                    !canDiscuss && "opacity-40",
                  )}
                >
                  <SymbolView name="bubble.left" size={18} tintColorClassName="accent-foreground" />
                  <Text className="font-t3-medium text-xs text-foreground">{copy.discuss}</Text>
                </Pressable>
              ) : null}
            </View>
            <Menu
              accessibilityLabel={`${bCopy.feedback} · ${displayItem.title}`}
              title={bCopy.feedback}
              actions={menuActions}
              onPressAction={({ nativeEvent: { event } }) => handleMenuAction(event)}
            >
              <View className="h-11 w-10 items-center justify-center">
                <SymbolView
                  name="ellipsis"
                  size={20}
                  tintColorClassName="accent-foreground-secondary"
                />
              </View>
            </Menu>
          </>
        ) : (
          <>
            <View className="mr-auto flex-row flex-wrap items-center gap-1">
              {canLove ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: isLoved }}
                  accessibilityLabel={isLoved ? pCopy.removeLove : pCopy.lovePost}
                  disabled={busy}
                  onPress={() => {
                    void Haptics.selectionAsync();
                    onToggleLove(!isLoved);
                  }}
                  hitSlop={4}
                  className={cn(
                    "h-11 w-10 items-center justify-center active:opacity-60",
                    busy && "opacity-40",
                  )}
                >
                  <IconHeart
                    color={isLoved ? "#e11d48" : theme.foreground}
                    fill={isLoved ? "#e11d48" : "none"}
                    size={20}
                  />
                </Pressable>
              ) : canSave ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: saved }}
                  accessibilityLabel={saved ? copy.unlike : copy.like}
                  onPress={toggleSave}
                  hitSlop={4}
                  className="h-11 w-10 items-center justify-center active:opacity-60"
                >
                  <IconHeart
                    color={theme.foreground}
                    fill={saved ? theme.foreground : "none"}
                    size={20}
                  />
                </Pressable>
              ) : null}
              {executableEnabled ? (
                item.buildStatus === "in_progress" ? (
                  <BriefActionPill
                    icon="clock"
                    label={pCopy.ideaBuilding}
                    disabled
                    onPress={() => {}}
                  />
                ) : item.buildStatus === "ready" && item.resultRef ? (
                  <BriefActionPill
                    icon={
                      item.resultRef.kind === "side_chat"
                        ? "bubble.left"
                        : item.resultRef.kind === "goal"
                          ? "target"
                          : "folder"
                    }
                    label={
                      item.resultRef.kind === "side_chat"
                        ? pCopy.openSideChat
                        : item.resultRef.kind === "goal"
                          ? pCopy.openGoal
                          : pCopy.openSpace
                    }
                    onPress={openExecutionResult}
                  />
                ) : item.buildStatus === "failed" ? (
                  <BriefActionPill
                    icon="arrow.uturn.backward"
                    label={pCopy.ideaRetry}
                    disabled={busy}
                    onPress={() => onExecuteIdea?.(item.actionPlan?.target)}
                  />
                ) : (
                  <>
                    <BriefActionPill
                      icon="bubble.left"
                      label={pCopy.activateChat}
                      disabled={busy}
                      onPress={() => onExecuteIdea?.("side_chat")}
                    />
                    <BriefActionPill
                      icon="plus"
                      label={pCopy.activateGoal}
                      disabled={busy}
                      onPress={() => onExecuteIdea?.("goal")}
                    />
                    <BriefActionPill
                      icon="folder.badge.plus"
                      label={pCopy.activateSpace}
                      disabled={busy}
                      onPress={() => onExecuteIdea?.("space")}
                    />
                  </>
                )
              ) : ideas && onActivateIdea ? (
                <>
                  <BriefActionPill
                    icon="bubble.left"
                    label={pCopy.activateChat}
                    disabled={busy || !canDiscuss}
                    onPress={discuss}
                  />
                  <BriefActionPill
                    icon="plus"
                    label={pCopy.activateGoal}
                    disabled={busy}
                    onPress={createGoal}
                  />
                  <BriefActionPill
                    icon="folder.badge.plus"
                    label={pCopy.activateSpace}
                    disabled={busy}
                    onPress={createSpace}
                  />
                </>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={copy.discuss}
                  disabled={!canDiscuss}
                  onPress={discuss}
                  hitSlop={4}
                  className={cn(
                    "min-h-11 flex-row items-center gap-1.5 px-1.5 active:opacity-60",
                    !canDiscuss && "opacity-40",
                  )}
                >
                  <SymbolView name="bubble.left" size={19} tintColorClassName="accent-foreground" />
                  <Text className="font-t3-medium text-sm text-foreground">{copy.discuss}</Text>
                </Pressable>
              )}
              {!ideas ? (
                <BriefIconAction
                  icon="info.circle"
                  label={pCopy.whyCreatedMenu}
                  onPress={() => setWhyDialogOpen(true)}
                />
              ) : null}
            </View>

            {ideas && onDismissIdea ? (
              <BriefIconAction
                icon="xmark"
                label={bCopy.hide}
                disabled={busy}
                onPress={onDismissIdea}
              />
            ) : null}

            <Menu
              accessibilityLabel={`${bCopy.feedback} · ${displayItem.title}`}
              title={bCopy.feedback}
              actions={menuActions}
              onPressAction={({ nativeEvent: { event } }) => handleMenuAction(event)}
            >
              <View className="h-11 w-10 items-center justify-center">
                <SymbolView
                  name="ellipsis"
                  size={20}
                  tintColorClassName="accent-foreground-secondary"
                />
              </View>
            </Menu>
          </>
        )}
      </View>

      {whyDialogOpen ? (
        <Sheet title={pCopy.whyCreatedDialogTitle} onClose={() => setWhyDialogOpen(false)}>
          <SheetScrollView
            contentContainerStyle={{
              paddingHorizontal: 18,
              paddingTop: 14,
              paddingBottom: 28,
              gap: 12,
            }}
          >
            <Text className="font-t3-semibold text-base text-foreground">{displayItem.title}</Text>
            {whyDetails.map((entry) => (
              <Text key={entry.key} className="text-sm leading-relaxed text-foreground-secondary">
                {entry.text}
              </Text>
            ))}
            <View className="flex-row flex-wrap justify-end gap-2 pt-2">
              {canOpenSource ? (
                <Button
                  size="compact"
                  tone="secondary"
                  icon={isNews ? "safari" : "info.circle"}
                  label={copy.source}
                  onPress={() => {
                    setWhyDialogOpen(false);
                    openSource();
                  }}
                />
              ) : null}
              <Button
                size="compact"
                tone="contrast"
                label={copy.close}
                onPress={() => setWhyDialogOpen(false)}
              />
            </View>
          </SheetScrollView>
        </Sheet>
      ) : null}
    </Animated.View>
  );
}

export function BriefFocusPreferencesSection({
  journal,
  busy,
  busyKey,
  onRun,
}: {
  readonly journal: PavraJournal;
  readonly busy: boolean;
  readonly busyKey: string | null;
  readonly onRun: (
    key: string,
    revision: string,
    change: PavraJournalChange,
  ) => Promise<"ok" | "failed" | "aborted">;
}) {
  const messages = useMessages();
  const copy = pavraWorkspaceCopy(messages);
  const jCopy = pavraJournalCopy(messages);
  const bCopy = pavraBriefingCopy(messages);
  const [draft, setDraft] = useState<BriefFocusDraft | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);

  if (!journal.briefing) return null;

  const evaluation = evaluateBriefFocusDraft(draft, journal);
  const value = draft?.text ?? journal.briefing.focus;

  const updateText = (text: string) => {
    setSaveFailed(false);
    setDraft((current) => {
      const base = current ?? createBriefFocusDraft(journal);
      return base ? { ...base, text } : null;
    });
  };

  const save = async () => {
    if (!draft) return;
    const change = buildBriefFocusChange(evaluation);
    if (!change) return;
    setSaveFailed(false);
    const status = await onRun("briefFocus", draft.baseRevision, change);
    if (status === "ok") setDraft(null);
    else if (status === "failed") setSaveFailed(true);
  };

  return (
    <View className="gap-2 border-t border-border-subtle pt-3">
      <View className="flex-row flex-wrap items-baseline justify-between gap-2">
        <Text accessibilityRole="header" className="min-w-0 shrink font-t3-semibold text-sm">
          {bCopy.focus}
        </Text>
        <Text
          className={cn(
            "text-xs tabular-nums",
            draft && !evaluation.valid ? "text-danger-foreground" : "text-foreground-muted",
          )}
        >
          {`${evaluation.length}/${PAVRA_BRIEF_FOCUS_CHARS}`}
        </Text>
      </View>
      <Text className="text-xs leading-relaxed text-foreground-muted">{bCopy.focusHint}</Text>
      <AppTextInput
        accessibilityLabel={bCopy.focus}
        placeholder={bCopy.focus}
        value={value}
        multiline
        maxLength={PAVRA_BRIEF_FOCUS_CHARS}
        textAlignVertical="top"
        editable={!busy}
        onChangeText={updateText}
        className="min-h-20 px-3 py-2 text-sm"
      />
      {evaluation.conflict ? (
        <View className="flex-row flex-wrap items-center gap-2">
          <Button
            size="compact"
            label={copy.reload}
            onPress={() => {
              setDraft((current) => (current ? reloadBriefFocusDraft(current, journal) : null));
              setSaveFailed(false);
            }}
          />
          <Text accessibilityRole="alert" className="min-w-0 flex-1 text-xs text-danger-foreground">
            {jCopy.conflict}
          </Text>
        </View>
      ) : saveFailed ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {copy.saveError}
        </Text>
      ) : null}
      {draft && (evaluation.dirty || saveFailed) ? (
        <View className="flex-row flex-wrap justify-end gap-2">
          <Button
            size="compact"
            label={bCopy.cancel}
            disabled={busy}
            onPress={() => {
              setDraft(null);
              setSaveFailed(false);
            }}
          />
          <Button
            size="compact"
            tone="contrast"
            label={bCopy.save}
            loading={busyKey === "briefFocus"}
            disabled={busy || !evaluation.valid || evaluation.conflict || !evaluation.dirty}
            onPress={() => void save()}
          />
        </View>
      ) : null}
    </View>
  );
}
