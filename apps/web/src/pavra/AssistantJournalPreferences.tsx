import {
  PAVRA_FEED_BRIEF_CHARS,
  PAVRA_TOPIC_CHARS,
  PAVRA_TOPICS_MAX,
} from "@t3tools/contracts/pavraJournal";
import { pavraTopicQuery } from "@t3tools/shared/pavra/news";
import {
  clockTime,
  parseClockTime,
  topicRefreshState,
} from "@t3tools/client-runtime/pavra/journal";
import type {
  PavraJournal,
  PavraJournalChange,
  PavraJournalPreferences,
} from "@t3tools/contracts/pavraJournal";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react";
import { GlobeIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { AssistantBriefFocus } from "./AssistantBriefFocus";

export interface JournalPreferencesDraft {
  readonly baseRevision: string;
  readonly autoNotes: boolean;
  readonly autoBriefs: boolean;
  readonly importantReminders: boolean;
  readonly quietFrom: string;
  readonly quietUntil: string;
}

export function initialPreferencesDraft(
  preferences: PavraJournalPreferences,
  baseRevision: string,
): JournalPreferencesDraft {
  return {
    baseRevision,
    autoNotes: preferences.autoNotes,
    autoBriefs: preferences.autoBriefs,
    importantReminders: preferences.importantReminders,
    quietFrom: clockTime(preferences.quietFrom),
    quietUntil: clockTime(preferences.quietUntil),
  };
}

export function buildPreferencesChange(
  draft: JournalPreferencesDraft,
): PavraJournalPreferences | null {
  const quietFrom = parseClockTime(draft.quietFrom);
  const quietUntil = parseClockTime(draft.quietUntil);
  if (quietFrom === null || quietUntil === null) return null;
  return {
    autoNotes: draft.autoNotes,
    autoBriefs: draft.autoBriefs,
    importantReminders: draft.importantReminders,
    quietFrom,
    quietUntil,
  };
}

export function AssistantJournalPreferences({
  journal,
  busy,
  proactiveSupported = true,
  timestampFormat,
  onUpdate,
}: {
  readonly journal: PavraJournal;
  readonly busy: boolean;
  readonly proactiveSupported?: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onUpdate: (revision: string, change: PavraJournalChange) => Promise<boolean>;
}) {
  const m = useMessages();
  const gt = useGT();
  const copy = pavraWorkspaceCopy(m);
  const jcopy = pavraJournalCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const idPrefix = useId();
  const now = Date.parse(useNowMinute() + ":00Z");

  const [prefsDraft, setPrefsDraft] = useState<JournalPreferencesDraft | null>(null);
  const [prefsFailed, setPrefsFailed] = useState(false);
  const [feedBriefDraft, setFeedBriefDraft] = useState<{
    readonly baseRevision: string;
    readonly text: string;
  } | null>(null);
  const [feedBriefFailed, setFeedBriefFailed] = useState(false);
  const [topicQuery, setTopicQuery] = useState("");
  const [topicFailed, setTopicFailed] = useState(false);

  const displayedBriefText = feedBriefDraft?.text ?? journal.feedBrief?.text ?? "";
  const feedBriefConflict =
    feedBriefDraft !== null && feedBriefDraft.baseRevision !== journal.revision;

  const saveFeedBrief = async () => {
    if (busy || !feedBriefDraft || feedBriefConflict) return;
    setFeedBriefFailed(false);
    const ok = await onUpdate(feedBriefDraft.baseRevision, {
      action: "setFeedBrief",
      text: feedBriefDraft.text.trim(),
    });
    if (ok) setFeedBriefDraft(null);
    else setFeedBriefFailed(true);
  };

  const displayed = prefsDraft ?? initialPreferencesDraft(journal.preferences, journal.revision);
  const fromMinutes = parseClockTime(displayed.quietFrom);
  const untilMinutes = parseClockTime(displayed.quietUntil);
  const parsedPreferences = buildPreferencesChange(displayed);
  const invalidQuietHours = fromMinutes === null || untilMinutes === null;
  const prefsConflict = prefsDraft !== null && prefsDraft.baseRevision !== journal.revision;

  const cleanedTopic = pavraTopicQuery(topicQuery);
  const duplicateTopic =
    cleanedTopic !== null &&
    journal.topics.some((topic) => topic.query.toLowerCase() === cleanedTopic.toLowerCase());
  const topicsFull = journal.topics.length >= PAVRA_TOPICS_MAX;

  const patchPreferences = (patch: Partial<Omit<JournalPreferencesDraft, "baseRevision">>) => {
    setPrefsFailed(false);
    setPrefsDraft((current) => ({
      ...(current ?? initialPreferencesDraft(journal.preferences, journal.revision)),
      ...patch,
    }));
  };

  const savePreferences = async () => {
    if (busy || !prefsDraft || prefsConflict || !parsedPreferences) return;
    setPrefsFailed(false);
    const ok = await onUpdate(prefsDraft.baseRevision, {
      action: "preferences",
      preferences: parsedPreferences,
    });
    if (ok) {
      setPrefsDraft(null);
    } else {
      setPrefsFailed(true);
    }
  };

  const runTopicChange = async (change: PavraJournalChange) => {
    if (busy) return false;
    setTopicFailed(false);
    const ok = await onUpdate(journal.revision, change);
    if (!ok) setTopicFailed(true);
    return ok;
  };

  const handleAddTopic = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || topicsFull || !cleanedTopic || duplicateTopic) return;
    const ok = await runTopicChange({ action: "addTopic", query: cleanedTopic });
    if (ok) setTopicQuery("");
  };

  const autoNotesId = `${idPrefix}-auto-notes`;
  const autoBriefsId = `${idPrefix}-auto-briefs`;
  const remindersId = `${idPrefix}-reminders`;
  const quietFromId = `${idPrefix}-quiet-from`;
  const quietUntilId = `${idPrefix}-quiet-until`;

  return (
    <div className="mb-6 rounded-2xl border border-border/80 bg-muted/25 p-4">
      <div className="flex flex-col gap-4">
        <div>
          <h3 className="text-sm font-semibold text-foreground">{jcopy.settings}</h3>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{jcopy.quietHint}</p>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{jcopy.modelHint}</p>
        </div>

        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <label
              htmlFor={autoNotesId}
              className="min-w-0 flex-1 cursor-pointer text-sm leading-snug text-foreground"
            >
              {jcopy.autoNotes}
            </label>
            <Switch
              id={autoNotesId}
              checked={displayed.autoNotes}
              disabled={busy}
              onCheckedChange={(checked) => patchPreferences({ autoNotes: checked })}
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <label
              htmlFor={autoBriefsId}
              className="min-w-0 flex-1 cursor-pointer text-sm leading-snug text-foreground"
            >
              {jcopy.autoBriefs}
            </label>
            <Switch
              id={autoBriefsId}
              checked={displayed.autoBriefs}
              disabled={busy}
              onCheckedChange={(checked) => patchPreferences({ autoBriefs: checked })}
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <label
              htmlFor={remindersId}
              className="min-w-0 flex-1 cursor-pointer text-sm leading-snug text-foreground"
            >
              {jcopy.importantReminders}
            </label>
            <Switch
              id={remindersId}
              checked={displayed.importantReminders}
              disabled={busy}
              onCheckedChange={(checked) => patchPreferences({ importantReminders: checked })}
            />
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <div className="grid grid-cols-2 gap-3">
            <label htmlFor={quietFromId} className="flex min-w-0 flex-col gap-1 text-xs">
              <span className="font-medium text-muted-foreground">{jcopy.quietFrom}</span>
              <Input
                id={quietFromId}
                size="sm"
                font="mono"
                inputMode="numeric"
                maxLength={10}
                placeholder="22:00"
                aria-invalid={fromMinutes === null || undefined}
                disabled={busy}
                value={displayed.quietFrom}
                onChange={(event) => patchPreferences({ quietFrom: event.target.value })}
              />
            </label>
            <label htmlFor={quietUntilId} className="flex min-w-0 flex-col gap-1 text-xs">
              <span className="font-medium text-muted-foreground">{jcopy.quietUntil}</span>
              <Input
                id={quietUntilId}
                size="sm"
                font="mono"
                inputMode="numeric"
                maxLength={10}
                placeholder="08:00"
                aria-invalid={untilMinutes === null || undefined}
                disabled={busy}
                value={displayed.quietUntil}
                onChange={(event) => patchPreferences({ quietUntil: event.target.value })}
              />
            </label>
          </div>
          <p
            className={cn(
              "text-xs leading-relaxed",
              invalidQuietHours ? "text-destructive-foreground" : "text-muted-foreground",
            )}
          >
            {jcopy.quietHours}
          </p>
        </div>

        {prefsConflict && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/30 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
          >
            <span className="min-w-0 flex-1">{jcopy.conflict}</span>
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setPrefsDraft(null);
                setPrefsFailed(false);
              }}
            >
              {copy.reload}
            </Button>
          </div>
        )}

        {prefsFailed && !prefsConflict && (
          <p role="alert" className="text-xs text-destructive-foreground">
            {copy.saveError}
          </p>
        )}

        {prefsDraft !== null && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setPrefsDraft(null);
                setPrefsFailed(false);
              }}
            >
              {copy.cancel}
            </Button>
            <Button
              size="sm"
              disabled={busy || prefsConflict || parsedPreferences === null}
              onClick={() => void savePreferences()}
            >
              {copy.save}
            </Button>
          </div>
        )}

        {journal.briefing !== undefined && (
          <AssistantBriefFocus
            key={journal.threadId}
            journal={journal}
            busy={busy}
            onUpdate={onUpdate}
          />
        )}

        {proactiveSupported && journal.feedBrief !== undefined && (
          <div className="border-t border-border/70 pt-4">
            <div className="flex items-baseline justify-between gap-2">
              <h4 className="text-sm font-semibold text-foreground">{pcopy.feedBriefTitle}</h4>
              <span className="text-xs tabular-nums text-muted-foreground">
                {displayedBriefText.length}/{PAVRA_FEED_BRIEF_CHARS}
              </span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {pcopy.feedBriefHint}
            </p>
            <div className="mt-2.5 flex flex-col gap-2">
              <Textarea
                rows={3}
                maxLength={PAVRA_FEED_BRIEF_CHARS}
                aria-label={pcopy.feedBriefTitle}
                placeholder={pcopy.feedBriefPlaceholder}
                disabled={busy}
                value={displayedBriefText}
                onChange={(event) => {
                  setFeedBriefFailed(false);
                  setFeedBriefDraft((current) => ({
                    baseRevision: current?.baseRevision ?? journal.revision,
                    text: event.target.value,
                  }));
                }}
              />
              {feedBriefConflict && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/30 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
                >
                  <span className="min-w-0 flex-1">{jcopy.conflict}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      setFeedBriefDraft(null);
                      setFeedBriefFailed(false);
                    }}
                  >
                    {copy.reload}
                  </Button>
                </div>
              )}
              {feedBriefFailed && !feedBriefConflict && (
                <p role="alert" className="text-xs text-destructive-foreground">
                  {copy.saveError}
                </p>
              )}
              {feedBriefDraft !== null && (
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      setFeedBriefDraft(null);
                      setFeedBriefFailed(false);
                    }}
                  >
                    {copy.cancel}
                  </Button>
                  <Button
                    size="sm"
                    disabled={busy || feedBriefConflict}
                    onClick={() => void saveFeedBrief()}
                  >
                    {copy.save}
                  </Button>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="border-t border-border/70 pt-4">
          <div className="flex items-baseline justify-between gap-2">
            <h4 className="text-sm font-semibold text-foreground">{jcopy.topics}</h4>
            <span className="text-xs tabular-nums text-muted-foreground">
              {journal.topics.length}/{PAVRA_TOPICS_MAX}
            </span>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{jcopy.topicHint}</p>

          <form
            className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center"
            onSubmit={(event) => void handleAddTopic(event)}
          >
            <div className="min-w-0 flex-1">
              <Input
                size="sm"
                aria-label={jcopy.query}
                placeholder={jcopy.query}
                maxLength={PAVRA_TOPIC_CHARS}
                disabled={busy || topicsFull}
                value={topicQuery}
                onChange={(event) => {
                  setTopicFailed(false);
                  setTopicQuery(event.target.value);
                }}
              />
            </div>
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={busy || topicsFull || !cleanedTopic || duplicateTopic}
            >
              {jcopy.addTopic}
            </Button>
          </form>

          {topicFailed && (
            <p role="alert" className="mt-2 text-xs text-destructive-foreground">
              {copy.saveError}
            </p>
          )}

          {journal.topics.length > 0 && (
            <ul className="mt-3 m-0 list-none divide-y divide-border/70 p-0">
              {journal.topics.map((topic) => {
                const state = topicRefreshState(topic, journal.preferences.autoBriefs, now);
                return (
                  <li key={topic.id} className="py-3 first:pt-1 last:pb-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span dir="auto" className="min-w-0 flex-1 text-sm font-medium wrap-anywhere">
                        {topic.query}
                      </span>
                      {topic.enabled && (
                        <Badge size="sm" variant="info">
                          {gt`Google News`}
                        </Badge>
                      )}
                      {topic.lastCheckedAt && (
                        <span className="shrink-0 text-xs text-muted-foreground">
                          <TimelineRowTimestamp
                            alwaysVisible
                            createdAt={topic.lastCheckedAt}
                            timestampFormat={timestampFormat}
                          />
                        </span>
                      )}
                    </div>
                    {topic.failed && (
                      <p role="status" className="mt-1 text-xs text-warning-foreground">
                        {jcopy.failedTopic}
                      </p>
                    )}
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <Button
                        size="xs"
                        variant={topic.enabled ? "secondary" : "outline"}
                        aria-pressed={topic.enabled}
                        disabled={busy}
                        onClick={() =>
                          void runTopicChange({
                            action: "enableTopic",
                            id: topic.id,
                            enabled: !topic.enabled,
                          })
                        }
                      >
                        <GlobeIcon aria-hidden />
                        {topic.enabled ? jcopy.disableTopic : jcopy.enableTopic}
                      </Button>
                      {topic.enabled && (
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          disabled={busy || state !== "refresh"}
                          onClick={() =>
                            void runTopicChange({ action: "refreshTopic", id: topic.id })
                          }
                        >
                          <RefreshCwIcon aria-hidden />
                          {jcopy[state]}
                        </Button>
                      )}
                      <Button
                        size="xs"
                        variant="ghost-destructive"
                        disabled={busy}
                        aria-label={copy.remove + " · " + topic.query}
                        onClick={() => void runTopicChange({ action: "removeTopic", id: topic.id })}
                      >
                        <Trash2Icon aria-hidden />
                        {copy.remove}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
