import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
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
import type { PavraResultChange, PavraWorkResult } from "@t3tools/contracts/pavraWorkspace";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react-native";
import { useContext, useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { projectEnvironment } from "../../state/projects";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import { resultKindIcon } from "./AssistantGoalDetail";
import {
  filterResultCandidates,
  filterSavedResults,
  matchingWorkOverview,
  popReportCursor,
  pushReportCursor,
  RESULT_FILTER_KINDS,
  type ResultFilterKind,
} from "./AssistantResults.logic";
import { usePersonalChatTheme } from "./PersonalChatTheme";

const noReports: readonly PavraTaskSummary[] = [];
const noOverview = Atom.make(AsyncResult.initial<never, never>());
const UNLINK_GOAL_ID = "__pavra_unlink_goal__";
const ALL_GOALS_ID = "__pavra_all_goals__";

interface OverviewState {
  readonly loading: boolean;
  readonly failed: boolean;
  readonly empty: boolean;
  readonly hasNewer: boolean;
  readonly hasOlder: boolean;
  readonly onRetry: () => void;
  readonly onNewer: () => void;
  readonly onOlder: () => void;
}

export function AssistantResults({
  session,
  messages,
  tasksSupported,
}: {
  readonly session: AssistantSession;
  readonly messages: readonly AssistantMessage[];
  readonly tasksSupported: boolean;
}) {
  const canReadOverview = useAtomValue(
    projectEnvironment.pavraWorkOverview.permissionAtom(session.threadRef.environmentId),
  );
  const hasResults = session.workspace.results?.threadId === session.threadRef.threadId;
  if (!hasResults) return null;
  return (
    <ResultsWithOverview
      key={`${session.threadRef.environmentId}:${session.threadRef.threadId}`}
      session={session}
      messages={messages}
      enabled={tasksSupported && session.tasksSupported === true && canReadOverview}
    />
  );
}

function ResultsWithOverview({
  session,
  messages,
  enabled,
}: {
  readonly session: AssistantSession;
  readonly messages: readonly AssistantMessage[];
  readonly enabled: boolean;
}) {
  const [cursors, setCursors] = useState<readonly (string | undefined)[]>([undefined]);
  const currentCursor = cursors[cursors.length - 1];
  // Opening a project thread suspends reads without losing the selected filter or report page.
  const overviewAtom = enabled
    ? projectEnvironment.pavraWorkOverviewAtom(session.threadRef, currentCursor)
    : noOverview;
  const progress = useAtomValue(overviewAtom);
  const retry = useAtomRefresh(overviewAtom);

  const overview =
    enabled && progress._tag === "Success"
      ? matchingWorkOverview(progress.value, session.threadRef.threadId)
      : null;
  const failed = progress._tag === "Failure" || (progress._tag === "Success" && overview === null);
  const loading = progress._tag === "Initial" || progress.waiting === true;

  const overviewState: OverviewState = {
    loading,
    failed,
    empty: overview !== null && overview.reports.length === 0 && cursors.length === 1,
    hasNewer: cursors.length > 1,
    hasOlder: overview?.nextBeforeTaskId != null,
    onRetry: retry,
    onNewer: () => {
      if (cursors.length > 1 && !loading) setCursors(popReportCursor(cursors));
    },
    onOlder: () => {
      const next = overview?.nextBeforeTaskId ?? null;
      if (next && !loading) setCursors(pushReportCursor(cursors, next));
    },
  };

  return (
    <ResultsBody
      session={session}
      messages={messages}
      reports={overview?.reports ?? noReports}
      overviewState={enabled ? overviewState : null}
    />
  );
}

function ResultsBody({
  session,
  messages,
  reports,
  overviewState,
}: {
  readonly session: AssistantSession;
  readonly messages: readonly AssistantMessage[];
  readonly reports: readonly PavraTaskSummary[];
  readonly overviewState: OverviewState | null;
}) {
  const m = useMessages();
  const wCopy = pavraWorkspaceCopy(m);
  const tCopy = pavraTrackingCopy(m);
  const format = useMessageTimeFormatter();
  const theme = usePersonalChatTheme();
  const registry = useContext(RegistryContext);
  const canUpdateWorkspace = useAtomValue(
    projectEnvironment.pavraUpdateWorkspace.permissionAtom(session.threadRef.environmentId),
  );

  const [filter, setFilter] = useState<ResultFilterKind>("all");
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(null);
  const [savedLimit, setSavedLimit] = useState(12);
  const [candidateLimit, setCandidateLimit] = useState(12);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ignore async save completions after leaving the results view.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const archived = session.workspace.chats.some(
    (row) => row.threadId === session.threadRef.threadId && row.archived,
  );
  const canMutate = !archived && canUpdateWorkspace;
  const activeGoalFilter =
    selectedGoalId && session.workspace.goals.some((row) => row.id === selectedGoalId)
      ? selectedGoalId
      : null;
  const selectedGoal = activeGoalFilter
    ? (session.workspace.goals.find((row) => row.id === activeGoalFilter) ?? null)
    : null;

  const saved = visibleResults(session);
  const filteredSaved = filterSavedResults(saved, filter, activeGoalFilter);
  const candidates = resultCandidates(session, messages, reports);
  const filteredCandidates = filterResultCandidates(candidates, filter);
  const showReports = filter === "all" || filter === "report";
  const hasLinkedSavedGoals = saved.some((item) => item.goalId !== null);
  const busy = busyKey !== null;

  const filterLabels: Record<ResultFilterKind, string> = {
    all: wCopy.all,
    report: tCopy.reports,
    message: tCopy.messages,
    files: tCopy.files,
  };

  const runResultChange = async (key: string, change: PavraResultChange): Promise<boolean> => {
    const allowed = registry.get(
      projectEnvironment.pavraUpdateWorkspace.permissionAtom(session.threadRef.environmentId),
    );
    if (!allowed || archived || inFlight.current) return false;
    inFlight.current = true;
    setBusyKey(key);
    let ok = false;
    try {
      ok = await session.save(change);
    } catch {
      ok = false;
    }
    inFlight.current = false;
    if (mounted.current) setBusyKey(null);
    return mounted.current && ok;
  };

  const removeSaved = async (id: string) => {
    const ok = await runResultChange(`remove:${id}`, { action: "removeResult", id });
    if (ok) setConfirmRemoveId(null);
  };

  const saveCandidate = async (candidate: ResultCandidate, key: string) => {
    await runResultChange(`save:${key}`, {
      action: "saveResult",
      source: candidate.source,
      ...(candidate.attachmentId !== undefined ? { attachmentId: candidate.attachmentId } : {}),
      goalId: null,
    });
  };

  return (
    <View className="gap-4">
      <Text className="text-xs leading-relaxed text-foreground-muted">{tCopy.privateHint}</Text>

      {archived ? (
        <View
          accessibilityRole="alert"
          className="flex-row items-start gap-2.5 rounded-2xl bg-subtle px-3.5 py-2.5"
        >
          <View className="pt-0.5">
            <SymbolView
              name="archivebox"
              size={15}
              tintColorClassName="accent-foreground-secondary"
            />
          </View>
          <Text className="min-w-0 flex-1 text-xs leading-relaxed text-foreground-secondary">
            {tCopy.archived}
          </Text>
        </View>
      ) : null}

      <View className="gap-2">
        <View className="flex-row flex-wrap items-center gap-1.5">
          {RESULT_FILTER_KINDS.map((kind) => {
            const selected = filter === kind;
            return (
              <Pressable
                key={kind}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => {
                  setFilter(kind);
                  setSavedLimit(12);
                  setCandidateLimit(12);
                }}
                className="min-h-10 items-center justify-center rounded-full border px-3 py-1.5 active:opacity-70"
                style={{
                  backgroundColor: selected ? theme.userBubble : theme.controlFill,
                  borderColor: theme.controlBorder,
                }}
              >
                <Text
                  className={cn(
                    "text-xs",
                    selected ? "font-t3-semibold text-foreground" : "text-foreground-secondary",
                  )}
                >
                  {filterLabels[kind]}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {hasLinkedSavedGoals && session.workspace.goals.length > 0 ? (
          <Menu
            accessibilityLabel={wCopy.goals}
            title={wCopy.goals}
            actions={[
              {
                id: ALL_GOALS_ID,
                title: wCopy.all,
                state: activeGoalFilter === null ? "on" : "off",
              },
              ...session.workspace.goals.map((goal) => ({
                id: goal.id,
                title: goal.title,
                state: activeGoalFilter === goal.id ? ("on" as const) : ("off" as const),
              })),
            ]}
            onPressAction={({ nativeEvent: { event } }) => {
              if (event === ALL_GOALS_ID) setSelectedGoalId(null);
              else if (session.workspace.goals.some((goal) => goal.id === event)) {
                setSelectedGoalId(event);
              }
            }}
          >
            <View
              className="min-h-10 flex-row items-center gap-2 self-start rounded-full border px-3 py-1.5"
              style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
            >
              <SymbolView
                name="target"
                size={14}
                tintColorClassName="accent-foreground-secondary"
              />
              <Text numberOfLines={1} className="max-w-52 shrink text-xs text-foreground">
                {selectedGoal ? selectedGoal.title : `${wCopy.goals} · ${wCopy.all}`}
              </Text>
              <SymbolView
                name="chevron.down"
                size={12}
                tintColorClassName="accent-foreground-muted"
              />
            </View>
          </Menu>
        ) : null}
      </View>

      <View className="gap-2.5">
        <View className="flex-row items-center gap-2">
          <Text
            accessibilityRole="header"
            className="font-t3-semibold text-sm text-foreground-secondary"
          >
            {tCopy.retained}
          </Text>
          <Text className="text-xs text-foreground-muted tabular-nums">{filteredSaved.length}</Text>
        </View>

        {filteredSaved.length === 0 ? (
          <Text className="py-2 text-sm leading-relaxed text-foreground-muted">
            {tCopy.noResult}
          </Text>
        ) : (
          <>
            {filteredSaved.slice(0, savedLimit).map((item) => (
              <SavedResultCard
                key={item.id}
                item={item}
                session={session}
                time={format(item.updatedAt)}
                canMutate={canMutate}
                busy={busy}
                busyKey={busyKey}
                confirming={confirmRemoveId === item.id}
                onRequestRemove={() => setConfirmRemoveId(item.id)}
                onCancelRemove={() => setConfirmRemoveId(null)}
                onConfirmRemove={() => void removeSaved(item.id)}
                onLinkGoal={(goalId) =>
                  void runResultChange(`link:${item.id}`, {
                    action: "linkResult",
                    id: item.id,
                    goalId,
                  })
                }
              />
            ))}
            {filteredSaved.length > savedLimit ? (
              <Button
                tone="text"
                label={tCopy.more}
                onPress={() => setSavedLimit(savedLimit + 12)}
              />
            ) : null}
          </>
        )}
      </View>

      <View className="gap-2.5 border-t border-border-subtle pt-4">
        <View className="flex-row flex-wrap items-center justify-between gap-2">
          <View className="flex-row items-center gap-2">
            <Text
              accessibilityRole="header"
              className="font-t3-semibold text-sm text-foreground-secondary"
            >
              {tCopy.saveResult}
            </Text>
            <Text className="text-xs text-foreground-muted tabular-nums">
              {filteredCandidates.length}
            </Text>
          </View>
          {showReports && overviewState && (overviewState.hasNewer || overviewState.hasOlder) ? (
            <View className="flex-row flex-wrap items-center gap-1.5">
              <Button
                size="compact"
                tone="secondary"
                icon="arrow.left"
                label={tCopy.newer}
                disabled={!overviewState.hasNewer || overviewState.loading}
                onPress={overviewState.onNewer}
              />
              <Button
                size="compact"
                tone="secondary"
                icon="arrow.right"
                label={tCopy.older}
                disabled={!overviewState.hasOlder || overviewState.loading}
                onPress={overviewState.onOlder}
              />
            </View>
          ) : null}
        </View>

        {overviewState?.failed ? (
          <View
            className="flex-row flex-wrap items-center gap-2 rounded-2xl border px-3.5 py-2.5"
            style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
          >
            <Text
              accessibilityRole="alert"
              className="min-w-0 flex-1 text-sm text-danger-foreground"
            >
              {tCopy.loadError}
            </Text>
            <Button size="compact" label={tCopy.retry} onPress={overviewState.onRetry} />
          </View>
        ) : null}

        {overviewState?.loading ? (
          <View className="items-center py-2">
            <AppActivityIndicator />
          </View>
        ) : null}

        {showReports &&
        overviewState &&
        !overviewState.failed &&
        !overviewState.loading &&
        !archived &&
        !filteredCandidates.some((candidate) => candidate.kind === "report") ? (
          <Text className="text-xs text-foreground-muted">
            {overviewState.empty ? tCopy.noReport : tCopy.reportsSaved}
          </Text>
        ) : null}

        {filteredCandidates.slice(0, candidateLimit).map((candidate) => {
          const key = resultCandidateKey(candidate);
          return (
            <View
              key={key}
              className="gap-2 rounded-2xl border p-3.5"
              style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${tCopy[candidate.kind]}, ${candidate.title}`}
                accessibilityHint={tCopy.open}
                onPress={() => session.openSource(candidate.source, candidate.title)}
                className="gap-1 active:opacity-70"
              >
                <View className="flex-row flex-wrap items-center justify-between gap-2">
                  <View className="flex-row items-center gap-1.5">
                    <SymbolView
                      name={resultKindIcon(candidate.kind)}
                      size={14}
                      tintColorClassName="accent-foreground-secondary"
                    />
                    <Text className="font-t3-medium text-xs text-foreground-secondary">
                      {tCopy[candidate.kind]}
                    </Text>
                  </View>
                  {candidate.updatedAt ? (
                    <Text className="text-2xs text-foreground-muted tabular-nums">
                      {format(candidate.updatedAt)}
                    </Text>
                  ) : null}
                </View>
                <Text numberOfLines={2} className="font-t3-medium text-base text-foreground">
                  {candidate.title}
                </Text>
                {candidate.preview ? (
                  <Text
                    numberOfLines={3}
                    className="text-sm leading-snug text-foreground-secondary"
                  >
                    {candidate.preview}
                  </Text>
                ) : null}
              </Pressable>
              <View className="flex-row flex-wrap items-center gap-2 pt-0.5">
                {canMutate ? (
                  <Button
                    size="compact"
                    tone="contrast"
                    icon="plus"
                    label={tCopy.saveResult}
                    loading={busyKey === `save:${key}`}
                    disabled={busy}
                    onPress={() => void saveCandidate(candidate, key)}
                  />
                ) : null}
                <Button
                  size="compact"
                  tone="secondary"
                  icon="arrow.up.right"
                  label={tCopy.open}
                  disabled={busy}
                  onPress={() => session.openSource(candidate.source, candidate.title)}
                />
              </View>
            </View>
          );
        })}

        {filteredCandidates.length > candidateLimit ? (
          <Button
            tone="text"
            label={tCopy.more}
            onPress={() => setCandidateLimit(candidateLimit + 12)}
          />
        ) : null}
      </View>
    </View>
  );
}

function SavedResultCard({
  item,
  session,
  time,
  canMutate,
  busy,
  busyKey,
  confirming,
  onRequestRemove,
  onCancelRemove,
  onConfirmRemove,
  onLinkGoal,
}: {
  readonly item: PavraWorkResult;
  readonly session: AssistantSession;
  readonly time: string;
  readonly canMutate: boolean;
  readonly busy: boolean;
  readonly busyKey: string | null;
  readonly confirming: boolean;
  readonly onRequestRemove: () => void;
  readonly onCancelRemove: () => void;
  readonly onConfirmRemove: () => void;
  readonly onLinkGoal: (goalId: string | null) => void;
}) {
  const m = useMessages();
  const wCopy = pavraWorkspaceCopy(m);
  const tCopy = pavraTrackingCopy(m);
  const theme = usePersonalChatTheme();
  const linkedGoal = item.goalId
    ? (session.workspace.goals.find((goal) => goal.id === item.goalId) ?? null)
    : null;
  const canLink = canMutate && (session.workspace.goals.length > 0 || item.goalId !== null);

  return (
    <View
      className="gap-2.5 rounded-2xl border p-3.5"
      style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${tCopy[item.kind]}, ${item.title}`}
        accessibilityHint={tCopy.open}
        onPress={() => session.openSource(item.source, item.title)}
        className="gap-1 active:opacity-70"
      >
        <View className="flex-row flex-wrap items-center justify-between gap-2">
          <View className="flex-row items-center gap-1.5">
            <SymbolView
              name={resultKindIcon(item.kind)}
              size={14}
              tintColorClassName="accent-foreground-secondary"
            />
            <Text className="font-t3-medium text-xs text-foreground-secondary">
              {tCopy[item.kind]}
            </Text>
          </View>
          <Text className="text-2xs text-foreground-muted tabular-nums">{time}</Text>
        </View>
        <Text numberOfLines={2} className="font-t3-medium text-base text-foreground">
          {item.title}
        </Text>
        {item.preview ? (
          <Text numberOfLines={3} className="text-sm leading-snug text-foreground-secondary">
            {item.preview}
          </Text>
        ) : null}
      </Pressable>

      {linkedGoal ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${wCopy.goals} · ${linkedGoal.title}`}
          accessibilityHint={session.openGoal ? tCopy.detail : wCopy.editGoal}
          onPress={() => {
            if (session.openGoal) session.openGoal(linkedGoal.id);
            else session.edit({ type: "goal", goal: linkedGoal });
          }}
          className="min-h-9 max-w-full flex-row items-center gap-1.5 self-start rounded-full bg-subtle px-2.5 py-1 active:opacity-60"
        >
          <SymbolView name="target" size={13} tintColorClassName="accent-primary-text" />
          <Text numberOfLines={1} className="shrink font-t3-medium text-xs text-primary-text">
            {linkedGoal.title}
          </Text>
        </Pressable>
      ) : null}

      {confirming ? (
        <View className="gap-2.5 border-t border-border-subtle pt-2.5">
          <Text className="text-sm leading-relaxed text-foreground">{tCopy.removeHint}</Text>
          <View className="flex-row flex-wrap justify-end gap-2">
            <Button
              size="compact"
              tone="secondary"
              label={wCopy.cancel}
              disabled={busy}
              onPress={onCancelRemove}
            />
            <Button
              size="compact"
              tone="danger"
              label={tCopy.remove}
              loading={busyKey === `remove:${item.id}`}
              disabled={busy}
              onPress={onConfirmRemove}
            />
          </View>
        </View>
      ) : (
        <View className="flex-row flex-wrap items-center gap-2 border-t border-border-subtle pt-2">
          <Button
            size="compact"
            tone="secondary"
            icon="arrow.up.right"
            label={tCopy.open}
            disabled={busy}
            onPress={() => session.openSource(item.source, item.title)}
          />
          {session.draft ? (
            <Button
              size="compact"
              tone="text"
              icon="bubble.left"
              label={tCopy.discuss}
              disabled={busy}
              onPress={() =>
                session.draft?.(formatResultDiscussionDraft(wCopy.discussPrompt, item))
              }
            />
          ) : null}
          {canLink ? (
            <Menu
              accessibilityLabel={`${item.goalId ? tCopy.changeGoal : tCopy.link} · ${item.title}`}
              title={item.goalId ? tCopy.changeGoal : tCopy.link}
              actions={[
                ...(item.goalId !== null
                  ? [
                      {
                        id: UNLINK_GOAL_ID,
                        title: tCopy.unlink,
                        attributes: { destructive: true },
                      },
                    ]
                  : []),
                ...session.workspace.goals.map((goal) => ({
                  id: goal.id,
                  title: goal.title,
                  state: item.goalId === goal.id ? ("on" as const) : ("off" as const),
                })),
              ]}
              onPressAction={({ nativeEvent: { event } }) => {
                if (busy) return;
                if (event === UNLINK_GOAL_ID) {
                  onLinkGoal(null);
                  return;
                }
                if (session.workspace.goals.some((goal) => goal.id === event)) {
                  onLinkGoal(event);
                }
              }}
            >
              <View
                className={cn(
                  "min-h-10 flex-row items-center gap-1.5 rounded-full bg-subtle px-3 py-1.5 active:opacity-70",
                  busy && "opacity-40",
                )}
              >
                <SymbolView
                  name="link"
                  size={14}
                  tintColorClassName="accent-foreground-secondary"
                />
                <Text className="font-t3-medium text-xs text-foreground">
                  {item.goalId ? tCopy.changeGoal : tCopy.link}
                </Text>
              </View>
            </Menu>
          ) : null}
          {canMutate ? (
            <Button
              size="compact"
              tone="text"
              icon="trash"
              label={tCopy.remove}
              disabled={busy}
              onPress={onRequestRemove}
            />
          ) : null}
        </View>
      )}
    </View>
  );
}
