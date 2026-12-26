import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  resultCandidates,
  resultCandidateKey,
  formatResultDiscussionDraft,
  type ResultCandidate,
} from "@t3tools/client-runtime/pavra/tracking";
import {
  visibleResults,
  type AssistantMessage,
  type AssistantSession,
} from "@t3tools/client-runtime/pavra/workspace";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import type { PavraWorkResult } from "@t3tools/contracts/pavraWorkspace";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react";
import {
  BookmarkPlusIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DatabaseIcon,
  FileTextIcon,
  ImageIcon,
  InfoIcon,
  Link2Icon,
  MessageCircleIcon,
  MonitorIcon,
  SquareCheckBigIcon,
  Trash2Icon,
  Unlink2Icon,
} from "lucide-react";
import { useRef, useState } from "react";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { cn } from "~/lib/utils";
import { projectEnvironment } from "~/state/projects";

const noTasks: readonly PavraTaskSummary[] = [];
const RESULT_KINDS = ["all", "report", "message", "image", "data", "document"] as const;
type ResultKindFilter = (typeof RESULT_KINDS)[number];

interface ReportsOverviewState {
  readonly loading: boolean;
  readonly failed: boolean;
  readonly empty: boolean;
  readonly hasNewer: boolean;
  readonly hasOlder: boolean;
  readonly onRetry: () => void;
  readonly onNewer: () => void;
  readonly onOlder: () => void;
}

function ResultKindIcon({ kind }: { readonly kind: PavraWorkResult["kind"] }) {
  if (kind === "report")
    return <MonitorIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />;
  if (kind === "message")
    return <MessageCircleIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />;
  if (kind === "image")
    return <ImageIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />;
  if (kind === "data")
    return <DatabaseIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />;
  return <FileTextIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />;
}

export function AssistantLibraryResults({
  session,
  messages,
  timestampFormat,
}: {
  readonly session: AssistantSession;
  readonly messages: readonly AssistantMessage[];
  readonly timestampFormat: TimestampFormat;
}) {
  const canReadOverview = useAtomValue(
    projectEnvironment.pavraWorkOverview.permissionAtom(session.threadRef.environmentId),
  );
  const hasResults = session.workspace.results?.threadId === session.threadRef.threadId;
  const threadKey = scopedThreadKey(session.threadRef);
  if (!hasResults) return null;
  if (session.tasksSupported === true && canReadOverview) {
    return (
      <ResultsWithOverview
        key={threadKey}
        session={session}
        messages={messages}
        timestampFormat={timestampFormat}
      />
    );
  }
  return (
    <ResultsBody
      key={threadKey}
      session={session}
      messages={messages}
      reports={noTasks}
      reportsState={null}
      timestampFormat={timestampFormat}
    />
  );
}

function ResultsWithOverview({
  session,
  messages,
  timestampFormat,
}: {
  readonly session: AssistantSession;
  readonly messages: readonly AssistantMessage[];
  readonly timestampFormat: TimestampFormat;
}) {
  const [cursors, setCursors] = useState<readonly (string | undefined)[]>([undefined]);
  const currentCursor = cursors[cursors.length - 1];
  const overviewAtom = projectEnvironment.pavraWorkOverviewAtom(session.threadRef, currentCursor);
  const progress = useAtomValue(overviewAtom);
  const retry = useAtomRefresh(overviewAtom);

  const overview =
    progress._tag === "Success" && progress.value.threadId === session.threadRef.threadId
      ? progress.value
      : null;
  const failed =
    progress._tag === "Failure" ||
    (progress._tag === "Success" && progress.value.threadId !== session.threadRef.threadId);
  const loading = progress._tag === "Initial" || progress.waiting;

  const reportsState: ReportsOverviewState = {
    loading,
    failed,
    empty: overview !== null && overview.reports.length === 0 && cursors.length === 1,
    hasNewer: cursors.length > 1,
    hasOlder: overview?.nextBeforeTaskId != null,
    onRetry: retry,
    onNewer: () => {
      if (cursors.length > 1 && !loading) setCursors(cursors.slice(0, -1));
    },
    onOlder: () => {
      const next = overview?.nextBeforeTaskId;
      if (next && !loading) setCursors([...cursors, next]);
    },
  };

  return (
    <ResultsBody
      session={session}
      messages={messages}
      reports={overview?.reports ?? noTasks}
      reportsState={reportsState}
      timestampFormat={timestampFormat}
    />
  );
}

function ResultsBody({
  session,
  messages,
  reports,
  reportsState,
  timestampFormat,
}: {
  readonly session: AssistantSession;
  readonly messages: readonly AssistantMessage[];
  readonly reports: readonly PavraTaskSummary[];
  readonly reportsState: ReportsOverviewState | null;
  readonly timestampFormat: TimestampFormat;
}) {
  const m = useMessages();
  const gt = useGT();
  const copy = pavraWorkspaceCopy(m);
  const acopy = pavraActivityCopy(m);
  const tcopy = pavraTrackingCopy(m);

  const [kindFilter, setKindFilter] = useState<ResultKindFilter>("all");
  const [savedLimit, setSavedLimit] = useState(12);
  const [messagesLimit, setMessagesLimit] = useState(6);
  const [filesLimit, setFilesLimit] = useState(6);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlightRef = useRef(false);

  const archived = session.workspace.chats.some(
    (chat) => chat.threadId === session.threadRef.threadId && chat.archived,
  );
  const saved = visibleResults(session);
  const candidates = resultCandidates(session, messages, reports);
  const goalsById = new Map(session.workspace.goals.map((goal) => [goal.id, goal]));

  const filteredSaved = saved.filter((item) => kindFilter === "all" || item.kind === kindFilter);

  const reportCandidates = candidates.filter((item) => item.kind === "report");
  const messageCandidates = candidates.filter((item) => item.kind === "message");
  const fileCandidates = candidates.filter(
    (item) => item.kind === "image" || item.kind === "data" || item.kind === "document",
  );

  const runMutation = async (task: () => Promise<boolean>) => {
    if (inFlightRef.current || busy || archived) return false;
    inFlightRef.current = true;
    setBusy(true);
    const ok = await task();
    inFlightRef.current = false;
    setBusy(false);
    return ok;
  };

  const saveCandidate = async (candidate: ResultCandidate) => {
    await runMutation(() =>
      session.save({
        action: "saveResult",
        source: candidate.source,
        ...(candidate.attachmentId !== undefined ? { attachmentId: candidate.attachmentId } : {}),
        goalId: null,
      }),
    );
  };

  const linkResultGoal = async (resultId: string, goalId: string | null) => {
    await runMutation(() => session.save({ action: "linkResult", id: resultId, goalId }));
  };

  const removeResult = async (resultId: string) => {
    const ok = await runMutation(() => session.save({ action: "removeResult", id: resultId }));
    if (ok) setConfirmRemoveId(null);
  };

  const openGoal = (goalId: string) => {
    if (session.openGoal) {
      session.openGoal(goalId);
      return;
    }
    const goal = goalsById.get(goalId);
    if (goal) session.edit({ type: "goal", goal });
  };

  const discussResult = (item: PavraWorkResult) => {
    if (session.draft) session.draft(formatResultDiscussionDraft(copy.discussPrompt, item));
  };

  const kindLabel = (kind: ResultKindFilter) => (kind === "all" ? copy.all : tcopy[kind]);

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="flex flex-col gap-1">
        <p className="text-xs leading-relaxed text-muted-foreground">{tcopy.privateHint}</p>
        {archived && (
          <p role="status" className="text-xs text-warning-foreground">
            {tcopy.archived}
          </p>
        )}
      </div>

      <section aria-label={tcopy.retained} className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">
            {tcopy.retained}{" "}
            <span className="text-xs font-normal tabular-nums text-muted-foreground">
              {saved.length}
            </span>
          </h3>
          {saved.length > 0 && (
            <Menu>
              <MenuTrigger render={<Button variant="ghost-muted" size="sm-pill" />}>
                {kindLabel(kindFilter)}
                <ChevronDownIcon aria-hidden />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuRadioGroup
                  value={kindFilter}
                  onValueChange={(value) => {
                    const next = RESULT_KINDS.find((kind) => kind === value);
                    if (next) {
                      setKindFilter(next);
                      setSavedLimit(12);
                    }
                  }}
                >
                  {RESULT_KINDS.map((kind) => (
                    <MenuRadioItem key={kind} value={kind}>
                      {kindLabel(kind)}
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuPopup>
            </Menu>
          )}
        </div>

        {saved.length === 0 ? (
          <p className="text-sm text-muted-foreground">{tcopy.noResult}</p>
        ) : filteredSaved.length === 0 ? (
          <p role="status" className="py-4 text-center text-sm text-muted-foreground">
            {copy.emptySearch}
          </p>
        ) : (
          <>
            <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
              {filteredSaved.slice(0, savedLimit).map((item) => {
                const linkedGoal = item.goalId ? (goalsById.get(item.goalId) ?? null) : null;
                const confirming = confirmRemoveId === item.id;
                return (
                  <li key={item.id} className="flex min-w-0 flex-col gap-2 py-3.5 first:pt-1">
                    <div className="flex min-w-0 items-start gap-2.5">
                      <span className="mt-0.5 shrink-0">
                        <ResultKindIcon kind={item.kind} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <button
                          type="button"
                          className="block w-full cursor-pointer text-start wrap-anywhere outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          onClick={() => session.openSource(item.source, item.title)}
                        >
                          <span dir="auto" className="block text-sm font-medium text-foreground">
                            {item.title}
                          </span>
                        </button>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
                          <span>{tcopy[item.kind]}</span>
                          <span aria-hidden>·</span>
                          <TimelineRowTimestamp
                            alwaysVisible
                            className="me-0"
                            createdAt={item.updatedAt}
                            timestampFormat={timestampFormat}
                          />
                        </div>
                        {item.preview && (
                          <p
                            dir="auto"
                            className="mt-1 line-clamp-3 text-xs/5 text-muted-foreground whitespace-pre-line wrap-anywhere"
                          >
                            {item.preview}
                          </p>
                        )}
                        {linkedGoal && (
                          <div className="mt-1.5">
                            <button
                              type="button"
                              onClick={() => openGoal(linkedGoal.id)}
                              className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md text-xs text-foreground/85 hover:underline"
                            >
                              <SquareCheckBigIcon
                                aria-hidden
                                className="size-3 shrink-0 text-muted-foreground"
                              />
                              <span
                                dir="auto"
                                className={cn(
                                  "truncate",
                                  linkedGoal.completed && "text-muted-foreground line-through",
                                )}
                              >
                                {linkedGoal.title}
                              </span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>

                    {confirming ? (
                      <div className="flex flex-col gap-2 rounded-xl border border-border bg-muted/25 p-3">
                        <p className="text-xs leading-relaxed text-foreground">
                          {tcopy.removeHint}
                        </p>
                        <div className="flex flex-wrap items-center justify-end gap-2">
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() => setConfirmRemoveId(null)}
                          >
                            {copy.cancel}
                          </Button>
                          <Button
                            size="xs"
                            variant="destructive"
                            disabled={busy || archived}
                            onClick={() => void removeResult(item.id)}
                          >
                            {tcopy.remove}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-1.5 ps-6.5">
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          onClick={() => session.openSource(item.source, item.title)}
                        >
                          <InfoIcon aria-hidden />
                          {tcopy.open}
                        </Button>
                        {session.draft && (
                          <Button
                            size="xs"
                            variant="ghost-muted"
                            onClick={() => discussResult(item)}
                          >
                            <MessageCircleIcon aria-hidden />
                            {tcopy.discuss}
                          </Button>
                        )}
                        {(session.workspace.goals.length > 0 || item.goalId !== null) && (
                          <Menu>
                            <MenuTrigger
                              render={
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={busy || archived}
                                  aria-label={
                                    (item.goalId ? tcopy.changeGoal : tcopy.link) +
                                    " · " +
                                    item.title
                                  }
                                />
                              }
                            >
                              <Link2Icon aria-hidden />
                              {item.goalId ? tcopy.changeGoal : tcopy.link}
                            </MenuTrigger>
                            <MenuPopup align="start">
                              <MenuGroup>
                                <MenuGroupLabel>{acopy.chooseGoal}</MenuGroupLabel>
                                <p className="max-w-64 px-2 pb-1.5 text-xs leading-relaxed text-muted-foreground">
                                  {tcopy.privateHint}
                                </p>
                                <MenuSeparator />
                                {item.goalId !== null && (
                                  <>
                                    <MenuItem
                                      disabled={busy || archived}
                                      onClick={() => void linkResultGoal(item.id, null)}
                                    >
                                      <Unlink2Icon aria-hidden />
                                      <span>{tcopy.unlink}</span>
                                    </MenuItem>
                                    {session.workspace.goals.length > 0 && <MenuSeparator />}
                                  </>
                                )}
                                {session.workspace.goals.map((goal) => {
                                  const selected = item.goalId === goal.id;
                                  return (
                                    <MenuItem
                                      key={goal.id}
                                      disabled={busy || archived}
                                      onClick={() =>
                                        void linkResultGoal(item.id, selected ? null : goal.id)
                                      }
                                    >
                                      <span
                                        dir="auto"
                                        className={cn(
                                          "min-w-0 max-w-[min(16rem,calc(100vw-5rem))] flex-1 whitespace-normal wrap-anywhere",
                                          goal.completed && "text-muted-foreground line-through",
                                        )}
                                      >
                                        {goal.title}
                                      </span>
                                      {selected && (
                                        <CheckIcon
                                          aria-hidden
                                          className="ms-auto size-3.5 shrink-0"
                                        />
                                      )}
                                    </MenuItem>
                                  );
                                })}
                              </MenuGroup>
                            </MenuPopup>
                          </Menu>
                        )}
                        {!archived && (
                          <Button
                            size="xs"
                            variant="ghost-destructive"
                            disabled={busy}
                            onClick={() => setConfirmRemoveId(item.id)}
                          >
                            <Trash2Icon aria-hidden />
                            {tcopy.remove}
                          </Button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            {filteredSaved.length > savedLimit && (
              <div className="self-start">
                <Button variant="ghost-muted" onClick={() => setSavedLimit(savedLimit + 12)}>
                  {tcopy.more}
                </Button>
              </div>
            )}
          </>
        )}
      </section>

      {!archived &&
        (reportsState !== null || messageCandidates.length > 0 || fileCandidates.length > 0) && (
          <div className="flex min-w-0 flex-col gap-6 border-t border-border pt-5">
            {reportsState !== null && (
              <section aria-label={tcopy.reports} className="flex min-w-0 flex-col gap-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-baseline gap-1.5">
                    <h3 className="text-sm font-semibold text-foreground">{tcopy.reports}</h3>
                    {reportCandidates.length > 0 && (
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {reportCandidates.length}
                      </span>
                    )}
                  </div>
                  {(reportsState.hasNewer || reportsState.hasOlder) && (
                    <div className="flex flex-wrap items-center gap-1">
                      <Button
                        size="xs"
                        variant="outline"
                        aria-label={tcopy.newer}
                        disabled={!reportsState.hasNewer || reportsState.loading}
                        onClick={reportsState.onNewer}
                      >
                        <ChevronLeftIcon aria-hidden />
                        <span className="hidden sm:inline">{tcopy.newer}</span>
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        aria-label={tcopy.older}
                        disabled={!reportsState.hasOlder || reportsState.loading}
                        onClick={reportsState.onOlder}
                      >
                        <span className="hidden sm:inline">{tcopy.older}</span>
                        <ChevronRightIcon aria-hidden />
                      </Button>
                    </div>
                  )}
                </div>

                {reportsState.failed ? (
                  <div
                    role="alert"
                    className="flex flex-wrap items-center gap-2 rounded-xl border border-border/80 bg-muted/25 px-3 py-2.5 text-xs"
                  >
                    <span className="min-w-0 flex-1">{tcopy.loadError}</span>
                    <Button size="xs" variant="outline" onClick={reportsState.onRetry}>
                      {tcopy.retry}
                    </Button>
                  </div>
                ) : reportsState.loading && reportCandidates.length === 0 ? (
                  <p role="status" className="text-xs text-muted-foreground">
                    {gt`Loading…`}
                  </p>
                ) : reportsState.empty || reportCandidates.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {reportsState.empty ? tcopy.noReport : tcopy.reportsSaved}
                  </p>
                ) : (
                  <ul className="m-0 flex list-none flex-col divide-y divide-border/70 p-0">
                    {reportCandidates.map((candidate) => (
                      <CandidateRow
                        key={resultCandidateKey(candidate)}
                        candidate={candidate}
                        busy={busy}
                        timestampFormat={timestampFormat}
                        onSave={() => void saveCandidate(candidate)}
                        onOpen={() => session.openSource(candidate.source, candidate.title)}
                      />
                    ))}
                  </ul>
                )}
              </section>
            )}

            {messageCandidates.length > 0 && (
              <section aria-label={tcopy.messages} className="flex min-w-0 flex-col gap-2">
                <div className="flex items-baseline justify-between gap-2">
                  <h3 className="text-sm font-semibold text-foreground">{tcopy.messages}</h3>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {messageCandidates.length}
                  </span>
                </div>
                <ul className="m-0 flex list-none flex-col divide-y divide-border/70 p-0">
                  {messageCandidates.slice(0, messagesLimit).map((candidate) => (
                    <CandidateRow
                      key={resultCandidateKey(candidate)}
                      candidate={candidate}
                      busy={busy}
                      timestampFormat={timestampFormat}
                      onSave={() => void saveCandidate(candidate)}
                      onOpen={() => session.openSource(candidate.source, candidate.title)}
                    />
                  ))}
                </ul>
                {messageCandidates.length > messagesLimit && (
                  <div className="self-start">
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      onClick={() => setMessagesLimit(messagesLimit + 8)}
                    >
                      {tcopy.more}
                    </Button>
                  </div>
                )}
              </section>
            )}

            {fileCandidates.length > 0 && (
              <section aria-label={tcopy.files} className="flex min-w-0 flex-col gap-2">
                <div className="flex items-baseline justify-between gap-2">
                  <h3 className="text-sm font-semibold text-foreground">{tcopy.files}</h3>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {fileCandidates.length}
                  </span>
                </div>
                <ul className="m-0 flex list-none flex-col divide-y divide-border/70 p-0">
                  {fileCandidates.slice(0, filesLimit).map((candidate) => (
                    <CandidateRow
                      key={resultCandidateKey(candidate)}
                      candidate={candidate}
                      busy={busy}
                      timestampFormat={timestampFormat}
                      onSave={() => void saveCandidate(candidate)}
                      onOpen={() => session.openSource(candidate.source, candidate.title)}
                    />
                  ))}
                </ul>
                {fileCandidates.length > filesLimit && (
                  <div className="self-start">
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      onClick={() => setFilesLimit(filesLimit + 8)}
                    >
                      {tcopy.more}
                    </Button>
                  </div>
                )}
              </section>
            )}
          </div>
        )}
    </div>
  );
}

function CandidateRow({
  candidate,
  busy,
  timestampFormat,
  onSave,
  onOpen,
}: {
  readonly candidate: ResultCandidate;
  readonly busy: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onSave: () => void;
  readonly onOpen: () => void;
}) {
  const tcopy = pavraTrackingCopy(useMessages());
  return (
    <li className="flex min-w-0 flex-col gap-2 py-3 first:pt-1">
      <div className="flex min-w-0 items-start gap-2.5">
        <span className="mt-0.5 shrink-0">
          <ResultKindIcon kind={candidate.kind} />
        </span>
        <div className="min-w-0 flex-1">
          <button
            type="button"
            className="block w-full cursor-pointer text-start wrap-anywhere outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={onOpen}
          >
            <span dir="auto" className="block text-sm font-medium text-foreground">
              {candidate.title}
            </span>
          </button>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
            <span>{tcopy[candidate.kind]}</span>
            {candidate.updatedAt && (
              <>
                <span aria-hidden>·</span>
                <TimelineRowTimestamp
                  alwaysVisible
                  className="me-0"
                  createdAt={candidate.updatedAt}
                  timestampFormat={timestampFormat}
                />
              </>
            )}
          </div>
          {candidate.preview && (
            <p
              dir="auto"
              className="mt-1 line-clamp-3 text-xs/5 text-muted-foreground whitespace-pre-line wrap-anywhere"
            >
              {candidate.preview}
            </p>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 ps-6.5">
        <Button size="xs" variant="outline" disabled={busy} onClick={onSave}>
          <BookmarkPlusIcon aria-hidden />
          {tcopy.saveResult}
        </Button>
        <Button size="xs" variant="ghost-muted" onClick={onOpen}>
          <InfoIcon aria-hidden />
          {tcopy.open}
        </Button>
      </div>
    </li>
  );
}
