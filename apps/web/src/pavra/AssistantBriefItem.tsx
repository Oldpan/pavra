import {
  journalDraft,
  journalGoal,
  journalItemToActivity,
} from "@t3tools/client-runtime/pavra/journal";
import { saveChange, type AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import type {
  PavraBriefFeedback,
  PavraBriefFeedbackActionKind,
  PavraBriefFeedbackKind,
  PavraJournalItem,
  PavraTaskSummary,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraBriefingCopy } from "@t3tools/shared/pavra/briefingCopy";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraNewsUrl } from "@t3tools/shared/pavra/news";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useMessages } from "gt-react";
import {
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
  MessageCircleIcon,
  MonitorIcon,
  PlusIcon,
  Repeat2Icon,
  RotateCcwIcon,
  ThumbsDownIcon,
  XIcon,
} from "lucide-react";
import { Fragment, useId, useState } from "react";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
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
  | "why"
  | "markRead"
  | "markUnread"
  | "later"
  | "irrelevant"
  | "repetitive"
  | "hide"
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
  readonly unread: boolean;
  readonly activeFeedback: PavraBriefFeedback | null;
  readonly busy: boolean;
  readonly labels: {
    readonly newGoal: string;
    readonly createSpace: string;
    readonly sendToMachine: string;
    readonly why: string;
    readonly markRead: string;
    readonly markUnread: string;
    readonly later: string;
    readonly irrelevant: string;
    readonly repetitive: string;
    readonly hide: string;
    readonly undo: string;
  };
}): readonly BriefItemMenuEntry[] {
  const { ideas, canReviewWork, unread, activeFeedback, busy, labels } = input;
  const entries: BriefItemMenuEntry[] = [
    { id: "newGoal", group: "action", label: labels.newGoal, disabled: false },
  ];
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
    case "why":
      return <InfoIcon aria-hidden />;
    case "markRead":
      return <CheckIcon aria-hidden />;
    case "markUnread":
      return <CircleDotIcon aria-hidden />;
    case "later":
      return <ClockIcon aria-hidden />;
    case "irrelevant":
      return <ThumbsDownIcon aria-hidden />;
    case "repetitive":
      return <Repeat2Icon aria-hidden />;
    case "hide":
      return <EyeOffIcon aria-hidden />;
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
  readonly onMarkRead: (itemId: string, read: boolean) => void;
  readonly onFeedback: (itemId: string, kind: PavraBriefFeedbackActionKind) => void;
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
  onMarkRead,
  onFeedback,
}: AssistantBriefItemProps) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const jcopy = pavraJournalCopy(m);
  const bcopy = pavraBriefingCopy(m);
  const taskCopy = pavraTaskCopy(m);
  const whyPanelId = useId();
  const [whyOpen, setWhyOpen] = useState(false);

  const isNews = item.source.kind === "news";
  const safeNewsUrl = item.source.kind === "news" ? pavraNewsUrl(item.source.url) : null;
  const activity = journalItemToActivity(item, saved);
  const canSave = activity !== null;
  const canDiscuss = Boolean(session.draft || activity);
  const canReviewWork =
    ideas &&
    Boolean(session.openWork) &&
    ((item.reason === "followUp" && item.source.kind === "task") ||
      buildIdeaWorkDraftText(item).length > 0);
  const reasonLabel = jcopy[item.reason];
  const sourceLabel = journalSourceLabel(item, session.workspace, tasks, {
    savedExcerpt: copy.savedExcerpt,
    unknownMachine: taskCopy.unknownMachine,
    tasks: taskCopy.tasks,
    taskStatus: (status) => pavraTaskStatusLabel(status, m),
  });
  const createdAt = item.source.kind === "news" ? item.source.publishedAt : item.updatedAt;
  const taskId = item.source.kind === "task" ? item.source.taskId : null;
  const matchedTask = taskId ? tasks.find((task) => task.id === taskId) : undefined;
  const focusMatches = focused ? matchedFocusTerms(item, focusText, topicQuery) : [];
  const showUnreadDot = unread && activeFeedback === null;
  const feedbackBadge = activeFeedback ? feedbackKindLabel(activeFeedback.kind, bcopy) : null;

  const openSource = () => {
    if (item.source.kind !== "news") {
      session.openSource(item.source, item.detail || item.title);
    }
  };

  const discuss = () => {
    if (session.draft) {
      session.draft(journalDraft(copy.discussPrompt, item));
    } else if (activity) {
      session.discuss(activity);
    }
  };

  const toggleSave = () => {
    if (activity) void session.save(saveChange(activity.source, activity.text, saved));
  };

  const createGoal = () => session.edit(journalGoal(item, saved));

  const createSpace = () =>
    session.edit({
      type: "space",
      draftTitle: buildIdeaSpaceDraftTitle(item),
    });

  const reviewWork = () => {
    if (!session.openWork) return;
    // A repeated task's summary is not the authorized instruction. Open its
    // original details so the user can review the exact request.
    if (item.reason === "followUp" && item.source.kind === "task") {
      openSource();
      return;
    }
    const text = buildIdeaWorkDraftText(item);
    if (text) session.openWork({ text });
  };

  const menuEntries = buildBriefItemMenuEntries({
    ideas,
    canReviewWork,
    unread,
    activeFeedback,
    busy,
    labels: {
      newGoal: copy.newGoal,
      createSpace: bcopy.createSpace,
      sendToMachine: bcopy.sendToMachine,
      why: bcopy.why,
      markRead: bcopy.markRead,
      markUnread: bcopy.markUnread,
      later: bcopy.later,
      irrelevant: bcopy.irrelevant,
      repetitive: bcopy.repetitive,
      hide: bcopy.hide,
      undo: bcopy.undo,
    },
  });

  const handleMenuAction = (id: BriefItemMenuActionId) => {
    switch (id) {
      case "newGoal":
        createGoal();
        return;
      case "createSpace":
        createSpace();
        return;
      case "sendToMachine":
        reviewWork();
        return;
      case "why":
        setWhyOpen((open) => !open);
        return;
      case "markRead":
        onMarkRead(item.id, true);
        return;
      case "markUnread":
        onMarkRead(item.id, false);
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
        {item.title}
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

      {item.detail.trim() && (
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
          {item.detail}
        </span>
      )}
    </>
  );

  return (
    <article
      id={`brief-item-${item.id}`}
      tabIndex={-1}
      className="flex py-4 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:gap-4 sm:py-5"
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

        {whyOpen && (
          <div
            id={whyPanelId}
            className="mt-2.5 flex flex-col gap-1 border-s-2 border-border ps-3 text-xs leading-relaxed text-muted-foreground wrap-anywhere"
          >
            <div className="flex items-start justify-between gap-2">
              <p className="m-0 min-w-0 flex-1">
                <span className="font-medium text-foreground/85">{reasonLabel}</span>
                <span aria-hidden> · </span>
                <span>{sourceLabel}</span>
                {topicQuery && (
                  <>
                    <span aria-hidden> · </span>
                    <span dir="auto">{topicQuery}</span>
                  </>
                )}
              </p>
              <Button
                size="icon-xs"
                variant="ghost-muted"
                className="shrink-0"
                aria-label={copy.close}
                onClick={() => setWhyOpen(false)}
              >
                <XIcon aria-hidden />
              </Button>
            </div>

            {important && <p className="m-0 text-warning-foreground">{bcopy.important}</p>}
            {focused && (
              <p className="m-0 text-info-foreground">
                {bcopy.focused}
                {focusMatches.length > 0 ? ` · ${focusMatches.join(", ")}` : ""}
              </p>
            )}
            {reduced && <p className="m-0">{bcopy.reduced}</p>}
            {activeFeedback && (
              <p className="m-0 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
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
            {isNews ? (
              safeNewsUrl ? (
                <div className="pt-0.5">
                  <Button
                    size="xs-multiline"
                    variant="ghost-muted"
                    render={<a href={safeNewsUrl} target="_blank" rel="noopener noreferrer" />}
                  >
                    <ExternalLinkIcon aria-hidden />
                    {copy.source}
                  </Button>
                </div>
              ) : null
            ) : (
              <div className="pt-0.5">
                <Button size="xs-multiline" variant="ghost-muted" onClick={openSource}>
                  {copy.source}
                </Button>
              </div>
            )}
          </div>
        )}

        <div className="mt-2.5 flex min-w-0 flex-wrap items-center gap-1 *:max-w-full">
          {canSave && (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-pressed={saved}
              aria-label={saved ? copy.unlike : copy.like}
              onClick={toggleSave}
            >
              <HeartIcon aria-hidden fill={saved ? "currentColor" : "none"} />
            </Button>
          )}

          <Button size="xs-multiline" variant="ghost" disabled={!canDiscuss} onClick={discuss}>
            <MessageCircleIcon aria-hidden />
            {copy.discuss}
          </Button>

          <span className="flex-1" />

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
                  aria-label={bcopy.feedback + " · " + item.title}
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
