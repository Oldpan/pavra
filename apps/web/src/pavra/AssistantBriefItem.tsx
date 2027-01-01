import {
  journalDraft,
  journalGoal,
  journalItemToActivity,
  resolveJournalItemPresentation,
} from "@t3tools/client-runtime/pavra/journal";
import { saveChange, type AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import type {
  PavraBriefFeedback,
  PavraBriefFeedbackActionKind,
  PavraBriefFeedbackKind,
  PavraJournalItem,
} from "@t3tools/contracts/pavraJournal";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { briefExplanation, pavraBriefingCopy } from "@t3tools/shared/pavra/briefingCopy";
import { pavraNewsUrl } from "@t3tools/shared/pavra/news";
import {
  ideaLaneLabel,
  pavraProactiveCopy,
  readerLinkLabel,
  stakeTypeLabel,
} from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useMessages } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BookmarkIcon,
  CheckIcon,
  CircleDotIcon,
  ClockIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  EyeOffIcon,
  FolderPlusIcon,
  GlobeIcon,
  HeartIcon,
  InfoIcon,
  LightbulbIcon,
  Loader2Icon,
  MessageCircleIcon,
  MonitorIcon,
  PlusIcon,
  Repeat2Icon,
  RotateCcwIcon,
  ThumbsDownIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { Fragment, useId, useState } from "react";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { cn } from "~/lib/utils";
import { AssistantAvatar } from "./AssistantAvatar";
import {
  buildIdeaSpaceDraftTitle,
  buildIdeaWorkDraftText,
  journalSourceLabel,
  matchedFocusTerms,
} from "./AssistantBriefSummary";

function feedbackKindLabel(
  kind: PavraBriefFeedbackKind,
  bcopy: ReturnType<typeof pavraBriefingCopy>,
): string {
  switch (kind) {
    case "later":
      return bcopy.later;
    case "hide":
      return bcopy.hidden;
    case "irrelevant":
      return bcopy.irrelevant;
    case "repetitive":
      return bcopy.repetitive;
  }
}

export type BriefItemMenuActionId =
  | "newGoal"
  | "createSpace"
  | "sendToMachine"
  | "saveExcerpt"
  | "why"
  | "markRead"
  | "markUnread"
  | "moveUp"
  | "moveDown"
  | "later"
  | "irrelevant"
  | "repetitive"
  | "hide"
  | "delete"
  | "undo";

export interface BriefItemMenuEntry {
  readonly id: BriefItemMenuActionId;
  readonly group: "action" | "context" | "feedback" | "undo";
  readonly label: string;
  readonly disabled: boolean;
}

export function buildBriefItemMenuEntries(input: {
  readonly ideas: boolean;
  readonly canReviewWork: boolean;
  readonly canSaveExcerpt?: boolean;
  readonly canMoveUp?: boolean;
  readonly canMoveDown?: boolean;
  readonly canDelete?: boolean;
  readonly unread: boolean;
  readonly activeFeedback: PavraBriefFeedback | null;
  readonly busy: boolean;
  readonly labels: {
    readonly newGoal: string;
    readonly createSpace: string;
    readonly sendToMachine: string;
    readonly saveExcerpt?: string;
    readonly why: string;
    readonly markRead: string;
    readonly markUnread: string;
    readonly moveUp?: string;
    readonly moveDown?: string;
    readonly later: string;
    readonly irrelevant: string;
    readonly repetitive: string;
    readonly hide: string;
    readonly delete?: string;
    readonly undo: string;
  };
}): readonly BriefItemMenuEntry[] {
  const {
    ideas,
    canReviewWork,
    canSaveExcerpt,
    canMoveUp,
    canMoveDown,
    canDelete,
    unread,
    activeFeedback,
    busy,
    labels,
  } = input;
  const entries: BriefItemMenuEntry[] = [
    { id: "newGoal", group: "action", label: labels.newGoal, disabled: false },
  ];
  if (canSaveExcerpt && labels.saveExcerpt) {
    entries.push({
      id: "saveExcerpt",
      group: "action",
      label: labels.saveExcerpt,
      disabled: busy,
    });
  }
  if (ideas) {
    entries.push({
      id: "createSpace",
      group: "action",
      label: labels.createSpace,
      disabled: false,
    });
    if (canReviewWork) {
      entries.push({
        id: "sendToMachine",
        group: "action",
        label: labels.sendToMachine,
        disabled: false,
      });
    }
  }
  entries.push(
    { id: "why", group: "context", label: labels.why, disabled: false },
    {
      id: unread ? "markRead" : "markUnread",
      group: "context",
      label: unread ? labels.markRead : labels.markUnread,
      disabled: busy,
    },
  );
  if (canMoveUp && labels.moveUp) {
    entries.push({ id: "moveUp", group: "context", label: labels.moveUp, disabled: busy });
  }
  if (canMoveDown && labels.moveDown) {
    entries.push({ id: "moveDown", group: "context", label: labels.moveDown, disabled: busy });
  }
  entries.push(
    { id: "later", group: "feedback", label: labels.later, disabled: busy },
    {
      id: "irrelevant",
      group: "feedback",
      label: labels.irrelevant,
      disabled: busy || activeFeedback?.kind === "irrelevant",
    },
    {
      id: "repetitive",
      group: "feedback",
      label: labels.repetitive,
      disabled: busy || activeFeedback?.kind === "repetitive",
    },
    {
      id: "hide",
      group: "feedback",
      label: labels.hide,
      disabled: busy || activeFeedback?.kind === "hide",
    },
  );
  if (canDelete && labels.delete) {
    entries.push({ id: "delete", group: "feedback", label: labels.delete, disabled: busy });
  }
  if (activeFeedback) {
    entries.push({ id: "undo", group: "undo", label: labels.undo, disabled: busy });
  }
  return entries;
}

function BriefMenuEntryIcon({ id }: { readonly id: BriefItemMenuActionId }) {
  switch (id) {
    case "newGoal":
      return <PlusIcon aria-hidden />;
    case "createSpace":
      return <FolderPlusIcon aria-hidden />;
    case "sendToMachine":
      return <MonitorIcon aria-hidden />;
    case "saveExcerpt":
      return <BookmarkIcon aria-hidden />;
    case "why":
      return <InfoIcon aria-hidden />;
    case "markRead":
      return <CheckIcon aria-hidden />;
    case "markUnread":
      return <CircleDotIcon aria-hidden />;
    case "moveUp":
      return <ArrowUpIcon aria-hidden />;
    case "moveDown":
      return <ArrowDownIcon aria-hidden />;
    case "later":
      return <ClockIcon aria-hidden />;
    case "irrelevant":
      return <ThumbsDownIcon aria-hidden />;
    case "repetitive":
      return <Repeat2Icon aria-hidden />;
    case "hide":
      return <EyeOffIcon aria-hidden />;
    case "delete":
      return <Trash2Icon aria-hidden />;
    case "undo":
      return <RotateCcwIcon aria-hidden />;
  }
}

export interface AssistantBriefItemProps {
  readonly item: PavraJournalItem;
  readonly session: AssistantSession;
  readonly ideas: boolean;
  readonly saved: boolean;
  readonly unread: boolean;
  readonly important: boolean;
  readonly focused: boolean;
  readonly reduced: boolean;
  readonly activeFeedback: PavraBriefFeedback | null;
  readonly focusText: string;
  readonly topicQuery?: string;
  readonly tasks: readonly PavraTaskSummary[];
  readonly timestampFormat: TimestampFormat;
  readonly busy: boolean;
  readonly canMoveUp?: boolean;
  readonly canMoveDown?: boolean;
  readonly onMarkRead: (itemId: string, read: boolean) => void;
  readonly onFeedback: (itemId: string, kind: PavraBriefFeedbackActionKind) => void;
  readonly onToggleLove?: (itemId: string, love: boolean) => void;
  readonly onDeleteItem?: (itemId: string) => void;
  readonly onMoveItem?: (itemId: string, direction: "up" | "down") => void;
  readonly onDismissIdea?: (item: PavraJournalItem) => void;
  readonly onActivateIdea?: (item: PavraJournalItem, target: "chat" | "goal" | "space") => void;
  readonly onExecuteIdea?: (
    item: PavraJournalItem,
    target?: "side_chat" | "goal" | "space",
  ) => void;
}

export function AssistantBriefItem({
  item,
  session,
  ideas,
  saved,
  unread,
  important,
  focused,
  reduced,
  activeFeedback,
  focusText,
  topicQuery,
  tasks,
  timestampFormat,
  busy,
  canMoveUp,
  canMoveDown,
  onMarkRead,
  onFeedback,
  onToggleLove,
  onDeleteItem,
  onMoveItem,
  onDismissIdea,
  onActivateIdea,
  onExecuteIdea,
}: AssistantBriefItemProps) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const bcopy = pavraBriefingCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const taskCopy = pavraTaskCopy(m);
  const whyPanelId = useId();
  const [whyOpen, setWhyOpen] = useState(false);

  const isNews = item.source.kind === "news";
  const safeNewsUrl = item.source.kind === "news" ? pavraNewsUrl(item.source.url) : null;
  const sourceTaskId = item.source.kind === "task" ? item.source.taskId : null;
  const fallbackWhy = briefExplanation(
    item,
    {
      machine: sourceTaskId
        ? tasks.find((task) => task.id === sourceTaskId)?.machineName
        : undefined,
      topic: topicQuery,
      focusTerms: focused ? matchedFocusTerms(item, focusText, topicQuery) : [],
      reduced,
    },
    m,
  );
  const presentation = resolveJournalItemPresentation(item, { pcopy, fallbackWhy });
  const displayItem: PavraJournalItem =
    presentation.title === item.title && presentation.detail === item.detail
      ? item
      : { ...item, title: presentation.title, detail: presentation.detail };
  const activity = journalItemToActivity(displayItem, saved);
  const canSave = activity !== null && !presentation.syntheticSource;
  const canLove = Boolean(onToggleLove) && session.museSupported === true;
  const isLoved = item.loved === true;
  const canDiscuss = Boolean(session.draft || activity);
  const canReviewWork =
    ideas &&
    Boolean(session.openWork) &&
    ((item.reason === "followUp" && item.source.kind === "task") ||
      buildIdeaWorkDraftText(displayItem).length > 0);
  const sourceLabel = journalSourceLabel(item, session.workspace, tasks, {
    savedExcerpt: copy.savedExcerpt,
    unknownMachine: taskCopy.unknownMachine,
    tasks: taskCopy.tasks,
    taskStatus: (status) => pavraTaskStatusLabel(status, m),
  });
  const createdAt = item.source.kind === "news" ? item.source.publishedAt : item.updatedAt;
  const taskId = item.source.kind === "task" ? item.source.taskId : null;
  const matchedTask = taskId ? tasks.find((task) => task.id === taskId) : undefined;
  const showUnreadDot = unread && activeFeedback === null && item.origin !== "onboarding";
  const feedbackBadge = activeFeedback ? feedbackKindLabel(activeFeedback.kind, bcopy) : null;
  const editionBadge =
    item.editionKind === "morning"
      ? pcopy.editionMorning
      : item.editionKind === "midday"
        ? pcopy.editionMidday
        : item.editionKind === "evening"
          ? pcopy.editionEvening
          : item.editionKind === "adhoc"
            ? pcopy.editionAdhoc
            : null;
  const whyText = presentation.whyText;
  const executableEnabled =
    ideas &&
    session.executableIdeasSupported === true &&
    (Boolean(onExecuteIdea) ||
      item.buildStatus === "in_progress" ||
      (item.buildStatus === "ready" && Boolean(item.resultRef)));
  const laneBadge = ideas ? ideaLaneLabel(item.lane, pcopy) : null;
  const verifiedSources = (item.sources ?? []).filter((src) => /^https:\/\//u.test(src.url));
  const showInlineWhy =
    !ideas &&
    (verifiedSources.length > 0 || item.readerLink !== undefined || item.stakeType !== undefined) &&
    whyText.trim().length > 0;
  const stakeBadgeVariant =
    item.stakeType === "act"
      ? ("warning" as const)
      : item.stakeType === "decide"
        ? ("info" as const)
        : item.stakeType === "watch"
          ? ("outline" as const)
          : ("secondary" as const);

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

  const openSource = () => {
    if (item.source.kind !== "news" && !presentation.syntheticSource) {
      session.openSource(item.source, displayItem.detail || displayItem.title);
    }
  };

  const discuss = () => {
    if (session.draft) {
      if (session.draft(journalDraft(copy.discussPrompt, displayItem)) !== false) {
        if (ideas && onActivateIdea) onActivateIdea(item, "chat");
      }
    } else if (activity) {
      session.discuss(activity);
      if (ideas && onActivateIdea) onActivateIdea(item, "chat");
    }
  };

  const toggleSave = () => {
    if (activity && !presentation.syntheticSource) {
      void session.save(saveChange(activity.source, activity.text, saved));
    }
  };

  const createGoal = () => {
    session.edit(
      journalGoal(displayItem, saved, {
        prefillIdea: ideas,
        ...(ideas && onActivateIdea ? { onSaved: () => onActivateIdea(item, "goal") } : {}),
      }),
    );
  };

  const createSpace = () => {
    session.edit({
      type: "space",
      draftTitle: buildIdeaSpaceDraftTitle(displayItem),
      ...(ideas && onActivateIdea ? { onSaved: () => onActivateIdea(item, "space") } : {}),
    });
  };

  const reviewWork = () => {
    if (!session.openWork) return;
    // A repeated task's summary is not the authorized instruction. Open its
    // original details so the user can review the exact request.
    if (item.reason === "followUp" && item.source.kind === "task") {
      openSource();
      return;
    }
    const text = buildIdeaWorkDraftText(displayItem);
    if (text) session.openWork({ text });
  };

  const menuEntries = buildBriefItemMenuEntries({
    ideas,
    canReviewWork,
    canSaveExcerpt: canSave && (canLove || Boolean(ideas && onActivateIdea)),
    canMoveUp: Boolean(canMoveUp && onMoveItem),
    canMoveDown: Boolean(canMoveDown && onMoveItem),
    canDelete: Boolean(onDeleteItem) && !ideas,
    unread,
    activeFeedback,
    busy,
    labels: {
      newGoal: copy.newGoal,
      createSpace: bcopy.createSpace,
      sendToMachine: bcopy.sendToMachine,
      saveExcerpt: saved ? copy.unlike : copy.saveExcerpt,
      why: pcopy.whyCreatedMenu,
      markRead: bcopy.markRead,
      markUnread: bcopy.markUnread,
      moveUp: pcopy.moveUp,
      moveDown: pcopy.moveDown,
      later: bcopy.later,
      irrelevant: bcopy.irrelevant,
      repetitive: bcopy.repetitive,
      hide: bcopy.hide,
      delete: pcopy.deletePost,
      undo: bcopy.undo,
    },
  });

  const handleMenuAction = (id: BriefItemMenuActionId) => {
    switch (id) {
      case "newGoal":
        createGoal();
        return;
      case "saveExcerpt":
        toggleSave();
        return;
      case "createSpace":
        createSpace();
        return;
      case "sendToMachine":
        reviewWork();
        return;
      case "why":
        setWhyOpen(true);
        return;
      case "markRead":
        onMarkRead(item.id, true);
        return;
      case "markUnread":
        onMarkRead(item.id, false);
        return;
      case "moveUp":
        onMoveItem?.(item.id, "up");
        return;
      case "moveDown":
        onMoveItem?.(item.id, "down");
        return;
      case "delete":
        onDeleteItem?.(item.id);
        return;
      case "later":
      case "irrelevant":
      case "repetitive":
      case "hide":
      case "undo":
        onFeedback(item.id, id);
    }
  };

  const body = (
    <>
      {(presentation.kicker ||
        (ideas && (item.featured || laneBadge || item.scores)) ||
        (!ideas && (item.stakeType || item.readerLink))) && (
        <span className="mb-1 flex flex-wrap items-center gap-1.5 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
          {item.emoji && <span aria-hidden>{item.emoji}</span>}
          {presentation.kicker && <span>{presentation.kicker}</span>}
          {!ideas && item.stakeType && (
            <Badge size="sm" variant={stakeBadgeVariant}>
              {stakeTypeLabel(item.stakeType, pcopy)}
            </Badge>
          )}
          {!ideas && item.actBy && (
            <Badge size="sm" variant="warning">
              <span>{pcopy.actByLabel}:</span>
              <TimelineRowTimestamp
                alwaysVisible
                createdAt={item.actBy}
                timestampFormat={timestampFormat}
              />
            </Badge>
          )}
          {!ideas && item.readerLink && (
            <Badge size="sm" variant="outline">
              {readerLinkLabel(item.readerLink, pcopy)}
            </Badge>
          )}
          {ideas && item.featured && (
            <Badge size="sm" variant="info">
              {pcopy.ideasFeatured}
            </Badge>
          )}
          {ideas && laneBadge && (
            <Badge size="sm" variant="outline">
              {laneBadge}
            </Badge>
          )}
          {ideas && item.scores && (
            <Badge size="sm" variant="secondary">
              {pcopy.ideaScoreLabel} {item.scores.composite.toFixed(1)}/10
            </Badge>
          )}
          {ideas && item.activationStatus === "activated" && (
            <Badge size="sm" variant="success">
              {pcopy.activatedBadge}
            </Badge>
          )}
        </span>
      )}
      <span
        dir="auto"
        className={cn(
          "block text-lg leading-snug text-balance wrap-anywhere",
          showUnreadDot ? "font-semibold text-foreground" : "font-medium text-foreground/85",
        )}
      >
        {showUnreadDot && (
          <span
            aria-hidden
            className="me-1.5 inline-block size-2 rounded-full bg-primary align-middle"
          />
        )}
        {displayItem.title}
      </span>

      <span className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex max-w-full min-w-0 items-center gap-1.5 font-medium text-foreground/80">
          {isNews ? (
            <GlobeIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground sm:hidden" />
          ) : item.source.kind === "task" ? (
            <MonitorIcon
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground sm:hidden"
            />
          ) : ideas ? (
            <LightbulbIcon
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground sm:hidden"
            />
          ) : (
            <AssistantAvatar className="size-5 rounded-md sm:hidden" />
          )}
          <span className="min-w-0 wrap-anywhere">{sourceLabel}</span>
        </span>
        <span aria-hidden>·</span>
        <span className="shrink-0">
          <TimelineRowTimestamp
            alwaysVisible
            createdAt={createdAt}
            timestampFormat={timestampFormat}
          />
        </span>
        {editionBadge && (
          <Badge size="sm" variant="outline">
            {editionBadge}
          </Badge>
        )}
        {important && (
          <Badge size="sm" variant="warning">
            {bcopy.important}
          </Badge>
        )}
        {!important && focused && activeFeedback === null && (
          <Badge size="sm" variant="info">
            {bcopy.focused}
          </Badge>
        )}
        {reduced && !focused && activeFeedback === null && (
          <Badge size="sm" variant="outline">
            {bcopy.reduced}
          </Badge>
        )}
        {feedbackBadge && (
          <Badge size="sm" variant="secondary">
            {feedbackBadge}
          </Badge>
        )}
      </span>

      {displayItem.detail.trim() && (
        <span
          dir="auto"
          className={cn(
            "mt-1.5 block text-sm leading-relaxed text-pretty whitespace-pre-line wrap-anywhere",
            reduced || activeFeedback !== null
              ? "line-clamp-4 text-muted-foreground"
              : ideas
                ? "line-clamp-4 text-base text-muted-foreground"
                : "line-clamp-6 text-base text-foreground/90",
          )}
        >
          {displayItem.detail}
        </span>
      )}
    </>
  );

  return (
    <article
      id={`brief-item-${item.id}`}
      tabIndex={-1}
      className="flex rounded-2xl border border-border/75 bg-card/70 p-4 outline-none motion-safe:transition-colors hover:border-border focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:gap-4 sm:p-5"
    >
      <div className="mt-0.5 hidden size-10 shrink-0 items-center justify-center rounded-xl text-muted-foreground sm:flex">
        {isNews ? (
          <GlobeIcon aria-hidden className="size-4.5" />
        ) : item.source.kind === "task" ? (
          <MonitorIcon aria-hidden className="size-4.5" />
        ) : ideas ? (
          <LightbulbIcon aria-hidden className="size-4.5" />
        ) : (
          <AssistantAvatar className="size-10" />
        )}
      </div>

      <div className="min-w-0 flex-1">
        {isNews ? (
          safeNewsUrl ? (
            <a
              href={safeNewsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="block w-full rounded-lg text-start wrap-anywhere outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {body}
            </a>
          ) : (
            <div className="w-full text-start wrap-anywhere">{body}</div>
          )
        ) : presentation.syntheticSource ? (
          <div className="w-full text-start wrap-anywhere">{body}</div>
        ) : (
          <button
            type="button"
            className="block w-full cursor-pointer rounded-lg text-start wrap-anywhere outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={openSource}
          >
            {body}
          </button>
        )}

        {matchedTask?.unreachable && (
          <p className="mt-1 text-xs text-warning-foreground">{taskCopy.unreachable}</p>
        )}

        {showInlineWhy && (
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{whyText}</p>
        )}

        {!ideas && verifiedSources.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-2xs font-medium text-muted-foreground">
              {pcopy.verifiedSourcesLabel}:
            </span>
            {verifiedSources.map((src) => (
              <a
                key={src.url}
                href={src.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/70 bg-muted/30 px-2 py-0.5 text-xs text-foreground/85 hover:border-border hover:text-foreground"
              >
                <ExternalLinkIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                <span className="truncate">
                  {src.publisher ? `${src.publisher}: ${src.title}` : src.title}
                </span>
              </a>
            ))}
          </div>
        )}

        {executableEnabled && item.buildStatus === "failed" && (
          <p role="alert" className="mt-1.5 text-xs text-destructive-foreground">
            {item.buildError ?? pcopy.ideaBuildFailed}
          </p>
        )}

        {whyOpen && (
          <Dialog
            open
            onOpenChange={(open) => {
              if (!open) setWhyOpen(false);
            }}
          >
            <DialogPopup id={whyPanelId} className="max-w-md">
              <DialogHeader>
                <DialogTitle>{pcopy.whyCreatedDialogTitle}</DialogTitle>
              </DialogHeader>
              <DialogPanel>
                <div className="flex flex-col gap-3 text-sm leading-relaxed text-muted-foreground">
                  <p className="m-0 text-foreground">{whyText}</p>
                  {activeFeedback && (
                    <p className="m-0 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
                      <span>{feedbackKindLabel(activeFeedback.kind, bcopy)}</span>
                      {activeFeedback.kind === "later" && activeFeedback.until && (
                        <>
                          <span aria-hidden>·</span>
                          <TimelineRowTimestamp
                            alwaysVisible
                            createdAt={activeFeedback.until}
                            timestampFormat={timestampFormat}
                          />
                        </>
                      )}
                    </p>
                  )}
                </div>
              </DialogPanel>
              <DialogFooter>
                {isNews ? (
                  safeNewsUrl ? (
                    <Button
                      size="sm"
                      variant="outline"
                      render={<a href={safeNewsUrl} target="_blank" rel="noopener noreferrer" />}
                    >
                      <ExternalLinkIcon aria-hidden />
                      {copy.source}
                    </Button>
                  ) : null
                ) : !presentation.syntheticSource ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setWhyOpen(false);
                      openSource();
                    }}
                  >
                    {copy.source}
                  </Button>
                ) : null}
                <Button size="sm" variant="secondary" onClick={() => setWhyOpen(false)}>
                  {copy.close}
                </Button>
              </DialogFooter>
            </DialogPopup>
          </Dialog>
        )}

        <div className="mt-2.5 flex min-w-0 flex-wrap items-center gap-1 *:max-w-full">
          {!ideas && canLove ? (
            <Button
              size="icon-sm"
              variant={isLoved ? "ghost-destructive" : "ghost"}
              disabled={busy}
              aria-pressed={isLoved}
              aria-label={isLoved ? pcopy.removeLove : pcopy.lovePost}
              onClick={() => onToggleLove?.(item.id, !isLoved)}
            >
              <HeartIcon aria-hidden fill={isLoved ? "currentColor" : "none"} />
            </Button>
          ) : canSave && (!ideas || !onActivateIdea) ? (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-pressed={saved}
              aria-label={saved ? copy.unlike : copy.like}
              onClick={toggleSave}
            >
              <HeartIcon aria-hidden fill={saved ? "currentColor" : "none"} />
            </Button>
          ) : null}

          {executableEnabled ? (
            item.buildStatus === "in_progress" ? (
              <Button size="xs-multiline" variant="secondary" disabled>
                <Loader2Icon aria-hidden className="animate-spin" />
                {pcopy.ideaBuilding}
              </Button>
            ) : item.buildStatus === "ready" && item.resultRef ? (
              <Button size="xs-multiline" variant="secondary" onClick={openExecutionResult}>
                {item.resultRef.kind === "side_chat" ? (
                  <>
                    <MessageCircleIcon aria-hidden />
                    {pcopy.openSideChat}
                  </>
                ) : item.resultRef.kind === "goal" ? (
                  <>
                    <PlusIcon aria-hidden />
                    {pcopy.openGoal}
                  </>
                ) : (
                  <>
                    <FolderPlusIcon aria-hidden />
                    {pcopy.openSpace}
                  </>
                )}
              </Button>
            ) : item.buildStatus === "failed" ? (
              <Button
                size="xs-multiline"
                variant="outline"
                disabled={busy}
                onClick={() => onExecuteIdea?.(item, item.actionPlan?.target)}
              >
                <RotateCcwIcon aria-hidden />
                {pcopy.ideaRetry}
              </Button>
            ) : (
              <>
                <Button
                  size="xs-multiline"
                  variant={item.actionPlan?.target === "side_chat" ? "secondary" : "ghost"}
                  disabled={busy}
                  onClick={() => onExecuteIdea?.(item, "side_chat")}
                >
                  <MessageCircleIcon aria-hidden />
                  {pcopy.activateChat}
                </Button>
                <Button
                  size="xs-multiline"
                  variant={item.actionPlan?.target === "goal" ? "secondary" : "ghost"}
                  disabled={busy}
                  onClick={() => onExecuteIdea?.(item, "goal")}
                >
                  <PlusIcon aria-hidden />
                  {pcopy.activateGoal}
                </Button>
                <Button
                  size="xs-multiline"
                  variant={item.actionPlan?.target === "space" ? "secondary" : "ghost"}
                  disabled={busy}
                  onClick={() => onExecuteIdea?.(item, "space")}
                >
                  <FolderPlusIcon aria-hidden />
                  {pcopy.activateSpace}
                </Button>
              </>
            )
          ) : (
            <>
              <Button size="xs-multiline" variant="ghost" disabled={!canDiscuss} onClick={discuss}>
                <MessageCircleIcon aria-hidden />
                {ideas && onActivateIdea ? pcopy.activateChat : copy.discuss}
              </Button>

              {ideas && onActivateIdea && (
                <>
                  <Button size="xs-multiline" variant="ghost" onClick={createGoal}>
                    <PlusIcon aria-hidden />
                    {pcopy.activateGoal}
                  </Button>
                  <Button size="xs-multiline" variant="ghost" onClick={createSpace}>
                    <FolderPlusIcon aria-hidden />
                    {pcopy.activateSpace}
                  </Button>
                </>
              )}
            </>
          )}

          <span className="flex-1" />

          {ideas && onDismissIdea && (
            <Button
              size="icon-sm"
              variant="ghost-muted"
              disabled={busy}
              aria-label={bcopy.hide + " · " + displayItem.title}
              onClick={() => onDismissIdea(item)}
            >
              <XIcon aria-hidden />
            </Button>
          )}

          {activeFeedback && (
            <Button
              size="xs-multiline"
              variant="secondary"
              disabled={busy}
              onClick={() => onFeedback(item.id, "undo")}
            >
              <RotateCcwIcon aria-hidden />
              {bcopy.undo}
            </Button>
          )}

          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost-muted"
                  aria-label={bcopy.feedback + " · " + displayItem.title}
                />
              }
            >
              <EllipsisIcon aria-hidden />
            </MenuTrigger>
            <MenuPopup align="end">
              {menuEntries.map((entry, index) => {
                const previous = index > 0 ? menuEntries[index - 1] : null;
                return (
                  <Fragment key={entry.id}>
                    {previous && previous.group !== entry.group && <MenuSeparator />}
                    <MenuItem disabled={entry.disabled} onClick={() => handleMenuAction(entry.id)}>
                      <BriefMenuEntryIcon id={entry.id} />
                      {entry.label}
                    </MenuItem>
                  </Fragment>
                );
              })}
            </MenuPopup>
          </Menu>
        </div>
      </div>
    </article>
  );
}
