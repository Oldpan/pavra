import { useAtomValue } from "@effect/atom-react";
import {
  isPavraExecutableIdeasSupported,
  isPavraGoalBookkeepingSupported,
  isPavraInteractiveSpacesSupported,
  isPavraMemorySupported,
} from "@t3tools/client-runtime/pavra/capabilities";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isPavraAgentThread } from "@t3tools/contracts/pavraAssistant";
import type { PavraJournalItem } from "@t3tools/contracts/pavraJournal";
import type { PavraSpaceProposal } from "@t3tools/contracts/pavraSpace";
import type {
  PavraGoalBookkeepingEntry,
  PavraGoalSuggestion,
} from "@t3tools/contracts/pavraWorkspace";
import { pavraMemoryCopy } from "@t3tools/shared/pavra/memoryCopy";
import {
  goalSuggestionKindLabel,
  ideaLaneLabel,
  pavraProactiveCopy,
  readerLinkLabel,
  stakeTypeLabel,
} from "@t3tools/shared/pavra/proactiveCopy";
import { useEffect, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import {
  resolveNitroGoalActionPermissions,
  resolveNitroIdeaActionMode,
  resolveNitroSpaceProposalActionMode,
  selectInsightsSubscriptionAtoms,
} from "./pavraInsightsSubscriptions.ts";

function isSafeHttpsUrl(url: string): boolean {
  return /^https:\/\//iu.test(url.trim());
}

export function PavraAssistantInsightsCard(threadRef: ScopedThreadRef) {
  if (!isPavraAgentThread(threadRef.threadId)) return null;
  return <InsightsGate threadRef={threadRef} />;
}

function InsightsGate({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const config = useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId));
  const memoryAllowed = useAtomValue(
    projectEnvironment.pavraMemoryCommand.permissionAtom(threadRef.environmentId),
  );
  const spaceProposalsAllowed = useAtomValue(
    projectEnvironment.pavraBuildSpaceProposal.permissionAtom(threadRef.environmentId),
  );
  const focused = useIsFocused();
  const ideasSupported = isPavraExecutableIdeasSupported(config) && config?.pavraJournal === true;
  const bookkeepingSupported =
    isPavraGoalBookkeepingSupported(config) && config?.pavraWorkspace === true;
  const memorySupported = memoryAllowed && isPavraMemorySupported(config);
  const interactiveSpacesSupported =
    spaceProposalsAllowed &&
    isPavraInteractiveSpacesSupported(config) &&
    config?.pavraJournal === true;
  if (
    !focused ||
    (!ideasSupported && !bookkeepingSupported && !memorySupported && !interactiveSpacesSupported)
  ) {
    return null;
  }
  return (
    <InsightsBody
      key={JSON.stringify([threadRef.environmentId, threadRef.threadId])}
      threadRef={threadRef}
      ideasSupported={ideasSupported}
      bookkeepingSupported={bookkeepingSupported}
      memorySupported={memorySupported}
      interactiveSpacesSupported={interactiveSpacesSupported}
      spaceProposalsAllowed={spaceProposalsAllowed}
    />
  );
}

function InsightsBody({
  threadRef,
  ideasSupported,
  bookkeepingSupported,
  memorySupported,
  interactiveSpacesSupported,
  spaceProposalsAllowed,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly ideasSupported: boolean;
  readonly bookkeepingSupported: boolean;
  readonly memorySupported: boolean;
  readonly interactiveSpacesSupported: boolean;
  readonly spaceProposalsAllowed: boolean;
}) {
  const theme = useTheme();
  const messages = useMessages();
  const copy = pavraProactiveCopy(messages);
  const mcopy = pavraMemoryCopy(messages);
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { journalAtom, workspaceAtom, bookkeepingAtom, memoryAtom, spaceProposalsAtom } =
    selectInsightsSubscriptionAtoms(
      threadRef,
      {
        ideasSupported,
        bookkeepingSupported,
        memorySupported,
        interactiveSpacesSupported,
        spaceProposalsAllowed,
      },
      projectEnvironment,
    );
  const journalRes = useAtomValue(journalAtom);
  const workspaceRes = useAtomValue(workspaceAtom);
  const bookkeepingRes = useAtomValue(bookkeepingAtom);
  const memoryRes = useAtomValue(memoryAtom);
  const spaceProposalsRes = useAtomValue(spaceProposalsAtom);

  const ideaItems = ideasSupported && journalRes._tag === "Success" ? journalRes.value.ideas : [];
  const researchedFeed =
    ideasSupported && journalRes._tag === "Success"
      ? journalRes.value.feed.filter((item) => (item.sources?.length ?? 0) > 0 || item.stakeType)
      : [];
  const activeGoals =
    bookkeepingSupported && workspaceRes._tag === "Success"
      ? workspaceRes.value.goals.filter((goal) => !goal.completed)
      : [];
  const bookkeepingEntries =
    bookkeepingSupported && bookkeepingRes._tag === "Success" ? bookkeepingRes.value.entries : [];
  const pendingSuggestionsCount = bookkeepingEntries.reduce(
    (sum, entry) => sum + entry.suggestions.filter((s) => s.status === "pending").length,
    0,
  );
  const primaryGoal =
    activeGoals.find((goal) =>
      bookkeepingEntries.some(
        (entry) =>
          entry.goalId === goal.id && entry.suggestions.some((s) => s.status === "pending"),
      ),
    ) ?? activeGoals[0];

  const memorySnapshot =
    memorySupported && memoryRes._tag === "Success" && memoryRes.value !== null
      ? memoryRes.value
      : null;
  const memorySummaryParts: string[] = [];
  if (memorySnapshot && memorySnapshot.scope === "main" && !memorySnapshot.paused) {
    const totalDurable =
      memorySnapshot.totalClaimsCount ??
      memorySnapshot.claims.filter((claim) => claim.status === "active").length;
    if (totalDurable > 0) {
      memorySummaryParts.push(`${mcopy.totalClaimsSummary} ${String(totalDurable)}`);
    }
    const counts = memorySnapshot.reflectiveCounts;
    if (counts) {
      if (counts.dreams > 0) {
        memorySummaryParts.push(`${mcopy.dreamsCountLabel} ${String(counts.dreams)}`);
      }
      if (counts.relationships > 0) {
        memorySummaryParts.push(`${mcopy.relationshipsCountLabel} ${String(counts.relationships)}`);
      }
      if (counts.playbooks > 0) {
        memorySummaryParts.push(`${mcopy.playbooksCountLabel} ${String(counts.playbooks)}`);
      }
    }
  }

  const activeSpaceProposals =
    interactiveSpacesSupported && spaceProposalsRes._tag === "Success"
      ? spaceProposalsRes.value.proposals.filter((p) => p.status !== "dismissed")
      : [];

  const showIdeasRow = ideasSupported && (ideaItems.length > 0 || researchedFeed.length > 0);
  const showGoalsRow = bookkeepingSupported && primaryGoal !== undefined;
  const showSpacesRow = interactiveSpacesSupported && activeSpaceProposals.length > 0;
  const showMemoryRow = memorySummaryParts.length > 0;
  if (!showIdeasRow && !showGoalsRow && !showSpacesRow && !showMemoryRow) return null;

  return (
    <View
      layout={{ borderWidth: 1, overflow: "hidden" }}
      style={{ background: theme.card, borderColor: theme.borderSubtle, cornerRadius: 16 }}
    >
      {showIdeasRow ? (
        <Pressable
          onPress={() => {
            dismissKeyboard();
            navigation.push("PavraIdeasDetail", {
              environmentId: threadRef.environmentId,
              threadId: threadRef.threadId,
            });
          }}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 12,
            paddingTop: 10,
            paddingBottom: 10,
          }}
        >
          <Icon name="lightbulb" size={14} color={theme.primaryText} />
          <Text
            fontSize={13}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flex: 1, minWidth: 0 }}
          >
            {copy.executableIdeasTitle}
          </Text>
          <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
            {String(ideaItems.length + researchedFeed.length)}
          </Text>
          <Icon name="chevron.right" size={11} color={theme.iconMuted} />
        </Pressable>
      ) : null}
      {showIdeasRow && showGoalsRow ? (
        <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
      ) : null}
      {showGoalsRow && primaryGoal ? (
        <Pressable
          onPress={() => {
            dismissKeyboard();
            navigation.push("PavraGoalDetail", {
              environmentId: threadRef.environmentId,
              threadId: threadRef.threadId,
              goalId: primaryGoal.id,
            });
          }}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 12,
            paddingTop: 10,
            paddingBottom: 10,
          }}
        >
          <Icon name="target" size={14} color={theme.primaryText} />
          <Text
            fontSize={13}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flex: 1, minWidth: 0 }}
          >
            {copy.goalAiBriefingTitle}
          </Text>
          {pendingSuggestionsCount > 0 ? (
            <Text fontSize={12} fontWeight="medium" color={theme.primaryText} numberOfLines={1}>
              {String(pendingSuggestionsCount)}
            </Text>
          ) : null}
          <Icon name="chevron.right" size={11} color={theme.iconMuted} />
        </Pressable>
      ) : null}
      {(showIdeasRow || showGoalsRow) && showSpacesRow ? (
        <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
      ) : null}
      {showSpacesRow ? (
        <Pressable
          onPress={() => {
            dismissKeyboard();
            navigation.push("PavraSpaceProposalsDetail", {
              environmentId: threadRef.environmentId,
              threadId: threadRef.threadId,
            });
          }}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 12,
            paddingTop: 10,
            paddingBottom: 10,
          }}
        >
          <Icon name="sparkles" size={14} color={theme.primaryText} />
          <Text
            fontSize={13}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flex: 1, minWidth: 0 }}
          >
            {copy.spaceProposalsTitle}
          </Text>
          <Text fontSize={12} fontWeight="medium" color={theme.primaryText} numberOfLines={1}>
            {String(activeSpaceProposals.length)}
          </Text>
          <Icon name="chevron.right" size={11} color={theme.iconMuted} />
        </Pressable>
      ) : null}
      {(showIdeasRow || showGoalsRow || showSpacesRow) && showMemoryRow ? (
        <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
      ) : null}
      {showMemoryRow ? (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 12,
            paddingTop: 10,
            paddingBottom: 10,
          }}
        >
          <Icon name="brain" size={14} color={theme.primaryText} />
          <Text
            fontSize={12}
            color={theme.secondary}
            numberOfLines={1}
            layout={{ flex: 1, minWidth: 0 }}
          >
            {memorySummaryParts.join(" · ")}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export function PavraIdeasDetailScreen() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PavraIdeasDetail"];
  const config = useAtomValue(serverEnvironment.configValueAtom(params.environmentId));
  const supported = isPavraExecutableIdeasSupported(config) && config?.pavraJournal === true;
  const focused = useIsFocused();
  useEffect(() => {
    if (!supported && focused) navigation.goBack();
  }, [supported, focused, navigation]);
  if (!supported || !focused) return null;
  return (
    <PavraIdeasDetailContent
      key={JSON.stringify([params.environmentId, params.threadId])}
      {...params}
    />
  );
}

function PavraIdeasDetailContent(props: DetailRoutes["PavraIdeasDetail"]) {
  const theme = useTheme();
  const copy = pavraProactiveCopy(useMessages());
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const journalRes = useAtomValue(projectEnvironment.pavraJournalAtom(props));
  const canExecuteIdeas = useAtomValue(
    projectEnvironment.pavraUpdateJournal.permissionAtom(props.environmentId),
  );
  const [executingIds, setExecutingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [localErrors, setLocalErrors] = useState<Readonly<Record<string, string>>>({});

  const journal = journalRes._tag === "Success" ? journalRes.value : null;
  const ideas = journal?.ideas ?? [];
  const feedItems = journal?.feed ?? [];

  const runExecuteIdea = async (item: PavraJournalItem) => {
    if (!canExecuteIdeas || !journal || executingIds.has(item.id)) return;
    setExecutingIds((prev) => new Set(prev).add(item.id));
    setLocalErrors((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    const outcome = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.pavraUpdateJournal,
      {
        environmentId: props.environmentId,
        input: {
          threadId: props.threadId,
          revision: journal.revision,
          change: { action: "executeIdea", itemId: item.id },
        },
      },
      { reportFailure: false },
    );
    setExecutingIds((prev) => {
      const next = new Set(prev);
      next.delete(item.id);
      return next;
    });
    if (outcome._tag === "Failure") {
      setLocalErrors((prev) => ({ ...prev, [item.id]: copy.ideaBuildFailed }));
    }
  };

  const openIdeaResult = (item: PavraJournalItem) => {
    const ref = item.resultRef;
    if (!ref) return;
    if (ref.kind === "side_chat") {
      navigation.replace("Thread", {
        environmentId: props.environmentId,
        threadId: ref.threadId,
        title: item.title,
        subtitle: "",
      });
      return;
    }
    if (ref.kind === "goal") {
      navigation.push("PavraGoalDetail", {
        environmentId: props.environmentId,
        threadId: props.threadId,
        goalId: ref.goalId,
      });
      return;
    }
    if (ref.kind === "space" && ref.editorThreadId) {
      navigation.replace("Thread", {
        environmentId: props.environmentId,
        threadId: ref.editorThreadId,
        title: item.title,
        subtitle: "",
      });
    }
  };

  const executeButtonLabel = (item: PavraJournalItem): string => {
    const target = item.actionPlan?.target ?? "side_chat";
    if (target === "goal") return copy.activateGoal;
    if (target === "space") return copy.activateSpace;
    return copy.activateChat;
  };

  const openResultLabel = (item: PavraJournalItem): string => {
    if (item.resultRef?.kind === "goal") return copy.openGoal;
    if (item.resultRef?.kind === "space") return copy.openSpace;
    return copy.openSideChat;
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <ScrollPage
        gap={16}
        paddingTop={16}
        paddingBottom={28}
        paddingHorizontal={20}
        background={theme.sheet}
      >
        {ideas.length > 0 ? (
          <GroupedSection key="ideas" title={copy.executableIdeasTitle}>
            {ideas.map((item) => {
              const laneLabel = ideaLaneLabel(item.lane, copy);
              const scoreText =
                item.scores !== undefined ? `${item.scores.composite.toFixed(1)}/10` : null;
              const actionMode = resolveNitroIdeaActionMode(item, {
                busy: executingIds.has(item.id),
                canExecute: canExecuteIdeas,
              });
              const isFailed = item.buildStatus === "failed" || Boolean(localErrors[item.id]);
              return (
                <View key={item.id} layout={{ padding: 14, gap: 8 }}>
                  <View
                    layout={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    {laneLabel ? (
                      <Text fontSize={11} fontWeight="bold" color={theme.primaryText}>
                        {laneLabel}
                      </Text>
                    ) : null}
                    {scoreText !== null ? (
                      <Text fontSize={11} color={theme.secondary}>
                        {`${copy.ideaScoreLabel} ${scoreText}`}
                      </Text>
                    ) : null}
                  </View>
                  <Text
                    fontSize={15}
                    fontWeight="semibold"
                    color={theme.foreground}
                    numberOfLines={0}
                  >
                    {item.title}
                  </Text>
                  <Text fontSize={13} lineHeight={19} color={theme.secondary} numberOfLines={0}>
                    {item.detail}
                  </Text>
                  {isFailed ? (
                    <Text fontSize={12} color={theme.danger} numberOfLines={0}>
                      {localErrors[item.id] ?? item.buildError ?? copy.ideaBuildFailed}
                    </Text>
                  ) : null}
                  {actionMode !== "read_only" ? (
                    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      {actionMode === "building" ? (
                        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                          <ActivityIndicator layout={{ width: 16, height: 16 }} />
                          <Text fontSize={13} color={theme.secondary}>
                            {copy.ideaBuilding}
                          </Text>
                        </View>
                      ) : actionMode === "ready" ? (
                        <Button
                          label={openResultLabel(item)}
                          tone="primary"
                          compact
                          onPress={() => openIdeaResult(item)}
                        />
                      ) : (
                        <Button
                          label={isFailed ? copy.ideaRetry : executeButtonLabel(item)}
                          tone={isFailed ? "secondary" : "primary"}
                          compact
                          onPress={() => void runExecuteIdea(item)}
                        />
                      )}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </GroupedSection>
        ) : null}

        {feedItems.length > 0 ? (
          <GroupedSection key="feed" title={copy.verifiedSourcesLabel}>
            {feedItems.map((item) => (
              <View key={item.id} layout={{ padding: 14, gap: 6 }}>
                <View
                  layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}
                >
                  {item.stakeType ? (
                    <Text fontSize={11} fontWeight="bold" color={theme.primaryText}>
                      {stakeTypeLabel(item.stakeType, copy)}
                    </Text>
                  ) : null}
                  {item.actBy ? (
                    <Text fontSize={11} color={theme.warningForeground}>
                      {`${copy.actByLabel} ${item.actBy}`}
                    </Text>
                  ) : null}
                  {item.readerLink ? (
                    <Text fontSize={11} color={theme.muted}>
                      {readerLinkLabel(item.readerLink, copy)}
                    </Text>
                  ) : null}
                </View>
                <Text
                  fontSize={15}
                  fontWeight="semibold"
                  color={theme.foreground}
                  numberOfLines={0}
                >
                  {item.title}
                </Text>
                <Text fontSize={13} lineHeight={19} color={theme.secondary} numberOfLines={0}>
                  {item.detail}
                </Text>
                {item.whyDidISeeThis ? (
                  <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                    {item.whyDidISeeThis}
                  </Text>
                ) : null}
                {item.sources && item.sources.length > 0 ? (
                  <View layout={{ gap: 4, paddingTop: 4 }}>
                    {item.sources
                      .filter((src) => isSafeHttpsUrl(src.url))
                      .map((src) => (
                        <Pressable
                          key={src.url}
                          onPress={() => openUrl(src.url)}
                          layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}
                        >
                          <Icon name="link" size={12} color={theme.primaryText} />
                          <Text
                            fontSize={12}
                            fontWeight="medium"
                            color={theme.primaryText}
                            numberOfLines={1}
                            layout={{ flex: 1, minWidth: 0 }}
                          >
                            {src.publisher ? `${src.publisher} · ${src.title}` : src.title}
                          </Text>
                        </Pressable>
                      ))}
                  </View>
                ) : null}
              </View>
            ))}
          </GroupedSection>
        ) : null}
      </ScrollPage>
    </View>
  );
}

export function PavraGoalDetailScreen() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PavraGoalDetail"];
  const config = useAtomValue(serverEnvironment.configValueAtom(params.environmentId));
  const supported = isPavraGoalBookkeepingSupported(config) && config?.pavraWorkspace === true;
  const focused = useIsFocused();
  useEffect(() => {
    if (!supported && focused) navigation.goBack();
  }, [supported, focused, navigation]);
  if (!supported || !focused) return null;
  return (
    <PavraGoalDetailContent
      key={JSON.stringify([params.environmentId, params.threadId, params.goalId ?? ""])}
      {...params}
    />
  );
}

function PavraGoalDetailContent(props: DetailRoutes["PavraGoalDetail"]) {
  const theme = useTheme();
  const copy = pavraProactiveCopy(useMessages());
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const workspaceRes = useAtomValue(projectEnvironment.pavraWorkspaceAtom(props));
  const bookkeepingRes = useAtomValue(projectEnvironment.pavraGoalBookkeepingAtom(props));
  const canStudyGoal = useAtomValue(
    projectEnvironment.pavraStudyGoalNow.permissionAtom(props.environmentId),
  );
  const canDecideSuggestion = useAtomValue(
    projectEnvironment.pavraDecideGoalSuggestion.permissionAtom(props.environmentId),
  );
  const { showStudyNow, showSuggestionActions } = resolveNitroGoalActionPermissions({
    canStudyGoal,
    canDecideSuggestion,
  });
  const [selectedGoalId, setSelectedGoalId] = useState<string | undefined>(props.goalId);
  const [studying, setStudying] = useState(false);
  const [studyFeedback, setStudyFeedback] = useState<string | null>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);

  const goals = workspaceRes._tag === "Success" ? workspaceRes.value.goals : [];
  const activeGoals = goals.filter((g) => !g.completed);
  const goal =
    goals.find((g) => g.id === selectedGoalId) ??
    goals.find((g) => g.id === props.goalId) ??
    activeGoals[0] ??
    goals[0] ??
    null;

  const entry: PavraGoalBookkeepingEntry | null =
    goal && bookkeepingRes._tag === "Success"
      ? (bookkeepingRes.value.entries.find((e) => e.goalId === goal.id) ?? null)
      : null;

  const subgoals = goal ? goals.filter((g) => g.parentId === goal.id) : [];

  const handleStudyNow = async () => {
    if (!showStudyNow || !goal || studying) return;
    setStudying(true);
    setStudyFeedback(null);
    const outcome = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.pavraStudyGoalNow,
      {
        environmentId: props.environmentId,
        input: { threadId: props.threadId, goalId: goal.id },
      },
      { reportFailure: false },
    );
    setStudying(false);
    setStudyFeedback(outcome._tag === "Success" ? copy.goalStudiedToast : copy.goalStudyFailed);
  };

  const handleDecide = async (suggestion: PavraGoalSuggestion, decision: "accept" | "dismiss") => {
    if (!showSuggestionActions || !goal || decidingId) return;
    setDecidingId(suggestion.suggestionId);
    const outcome = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.pavraDecideGoalSuggestion,
      {
        environmentId: props.environmentId,
        input: {
          threadId: props.threadId,
          goalId: goal.id,
          suggestionId: suggestion.suggestionId,
          decision,
        },
      },
      { reportFailure: false },
    );
    setDecidingId(null);
    if (outcome._tag === "Success" && decision === "accept") {
      if (outcome.value.threadId) {
        navigation.replace("Thread", {
          environmentId: props.environmentId,
          threadId: outcome.value.threadId,
          title: suggestion.title,
          subtitle: "",
        });
      } else if (outcome.value.goalId) {
        setSelectedGoalId(outcome.value.goalId);
      }
    }
  };

  const openSuggestionResult = (suggestion: PavraGoalSuggestion) => {
    const ref = suggestion.resultRef;
    if (!ref) return;
    if (ref.kind === "side_chat") {
      navigation.replace("Thread", {
        environmentId: props.environmentId,
        threadId: ref.threadId,
        title: suggestion.title,
        subtitle: "",
      });
    } else if (ref.kind === "subgoal") {
      setSelectedGoalId(ref.goalId);
    }
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <ScrollPage
        gap={16}
        paddingTop={16}
        paddingBottom={28}
        paddingHorizontal={20}
        background={theme.sheet}
      >
        {!goal ? (
          <Text key="empty" fontSize={14} color={theme.secondary}>
            {copy.goalAiBriefingEmpty}
          </Text>
        ) : (
          <>
            <GroupedSection key="summary" title={copy.goalBriefingTitle}>
              <View layout={{ padding: 14, gap: 6 }}>
                <Text
                  fontSize={16}
                  fontWeight="semibold"
                  color={theme.foreground}
                  numberOfLines={0}
                >
                  {goal.title}
                </Text>
                {goal.detail ? (
                  <Text fontSize={13} lineHeight={19} color={theme.secondary} numberOfLines={0}>
                    {goal.detail}
                  </Text>
                ) : null}
                <Text fontSize={12} color={theme.muted}>
                  {`${copy.goalBriefingSubgoals}: ${String(subgoals.length)}`}
                </Text>
              </View>
            </GroupedSection>

            <GroupedSection key="ai-briefing" title={copy.goalAiBriefingTitle}>
              <View layout={{ padding: 14, gap: 10 }}>
                <Text fontSize={14} lineHeight={20} color={theme.foreground} numberOfLines={0}>
                  {entry?.briefingSummary ?? copy.goalAiBriefingEmpty}
                </Text>
                {entry && entry.updates.length > 0 ? (
                  <View layout={{ gap: 6 }}>
                    <Text fontSize={12} fontWeight="semibold" color={theme.secondary}>
                      {copy.goalRecentUpdates}
                    </Text>
                    {entry.updates.slice(0, 4).map((upd) => (
                      <View key={`${upd.at}:${upd.summary}`} layout={{ gap: 2 }}>
                        <Text fontSize={13} color={theme.foreground} numberOfLines={0}>
                          {upd.summary}
                        </Text>
                        {upd.evidence ? (
                          <Text fontSize={11} color={theme.muted} numberOfLines={0}>
                            {upd.evidence}
                          </Text>
                        ) : null}
                      </View>
                    ))}
                  </View>
                ) : null}
                {studyFeedback ? (
                  <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                    {studyFeedback}
                  </Text>
                ) : null}
                {showStudyNow ? (
                  <Button
                    label={studying ? copy.goalStudying : copy.goalStudyNow}
                    tone="secondary"
                    compact
                    disabled={studying}
                    onPress={() => void handleStudyNow()}
                  />
                ) : null}
              </View>
            </GroupedSection>

            {entry && entry.suggestions.length > 0 ? (
              <GroupedSection key="suggestions" title={copy.goalSuggestionsTitle}>
                {entry.suggestions.map((suggestion) => {
                  const busy = decidingId === suggestion.suggestionId;
                  return (
                    <View key={suggestion.suggestionId} layout={{ padding: 14, gap: 8 }}>
                      <Text fontSize={11} fontWeight="bold" color={theme.primaryText}>
                        {goalSuggestionKindLabel(suggestion.actionKind, copy)}
                      </Text>
                      <Text
                        fontSize={14}
                        fontWeight="semibold"
                        color={theme.foreground}
                        numberOfLines={0}
                      >
                        {suggestion.title}
                      </Text>
                      <Text fontSize={13} lineHeight={18} color={theme.secondary} numberOfLines={0}>
                        {suggestion.reason}
                      </Text>
                      {suggestion.status === "pending" ? (
                        showSuggestionActions ? (
                          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                            <Button
                              label={copy.goalSuggestionAccept}
                              tone="primary"
                              compact
                              disabled={busy}
                              onPress={() => void handleDecide(suggestion, "accept")}
                            />
                            <Button
                              label={copy.goalSuggestionDismiss}
                              tone="secondary"
                              compact
                              disabled={busy}
                              onPress={() => void handleDecide(suggestion, "dismiss")}
                            />
                          </View>
                        ) : null
                      ) : suggestion.status === "accepted" ? (
                        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                          <Text fontSize={12} fontWeight="medium" color={theme.done}>
                            {copy.goalSuggestionAccepted}
                          </Text>
                          {suggestion.resultRef?.kind === "side_chat" ? (
                            <Button
                              label={copy.openSideChat}
                              tone="secondary"
                              compact
                              onPress={() => openSuggestionResult(suggestion)}
                            />
                          ) : suggestion.resultRef?.kind === "subgoal" ? (
                            <Button
                              label={copy.goalSuggestionOpenSubgoal}
                              tone="secondary"
                              compact
                              onPress={() => openSuggestionResult(suggestion)}
                            />
                          ) : suggestion.resultRef?.kind === "routine_proposal" ? (
                            <Text fontSize={12} color={theme.primaryText}>
                              {copy.goalSuggestionReviewRoutine}
                            </Text>
                          ) : null}
                        </View>
                      ) : (
                        <Text fontSize={12} color={theme.muted}>
                          {copy.goalSuggestionDismissed}
                        </Text>
                      )}
                    </View>
                  );
                })}
              </GroupedSection>
            ) : null}

            {activeGoals.length > 1 ? (
              <GroupedSection key="other-goals" title={copy.goalsSectionTitle}>
                {activeGoals
                  .filter((candidate) => candidate.id !== goal.id)
                  .map((candidate) => (
                    <GroupedRow
                      key={candidate.id}
                      title={candidate.title}
                      chevron
                      onPress={() => setSelectedGoalId(candidate.id)}
                    />
                  ))}
              </GroupedSection>
            ) : null}
          </>
        )}
      </ScrollPage>
    </View>
  );
}

export function PavraSpaceProposalsDetailScreen() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PavraSpaceProposalsDetail"];
  const config = useAtomValue(serverEnvironment.configValueAtom(params.environmentId));
  const spaceProposalsAllowed = useAtomValue(
    projectEnvironment.pavraBuildSpaceProposal.permissionAtom(params.environmentId),
  );
  const supported =
    spaceProposalsAllowed &&
    isPavraInteractiveSpacesSupported(config) &&
    config?.pavraJournal === true;
  const focused = useIsFocused();
  useEffect(() => {
    if (!supported && focused) navigation.goBack();
  }, [supported, focused, navigation]);
  if (!supported || !focused) return null;
  return (
    <PavraSpaceProposalsDetailContent
      key={JSON.stringify([params.environmentId, params.threadId])}
      {...params}
    />
  );
}

function PavraSpaceProposalsDetailContent(props: DetailRoutes["PavraSpaceProposalsDetail"]) {
  const theme = useTheme();
  const copy = pavraProactiveCopy(useMessages());
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const proposalsRes = useAtomValue(projectEnvironment.pavraSpaceProposalsAtom(props));
  const canBuild = useAtomValue(
    projectEnvironment.pavraBuildSpaceProposal.permissionAtom(props.environmentId),
  );
  const canDismiss = useAtomValue(
    projectEnvironment.pavraDismissSpaceProposal.permissionAtom(props.environmentId),
  );
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [localErrors, setLocalErrors] = useState<Readonly<Record<string, string>>>({});

  const proposals =
    proposalsRes._tag === "Success"
      ? proposalsRes.value.proposals.filter((p) => p.status !== "dismissed")
      : [];

  const handleBuild = async (proposal: PavraSpaceProposal) => {
    if (!canBuild || busyIds.has(proposal.proposalId)) return;
    setBusyIds((prev) => new Set(prev).add(proposal.proposalId));
    setLocalErrors((prev) => {
      const next = { ...prev };
      delete next[proposal.proposalId];
      return next;
    });
    const outcome = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.pavraBuildSpaceProposal,
      {
        environmentId: props.environmentId,
        input: { threadId: props.threadId, proposalId: proposal.proposalId },
      },
      { reportFailure: false },
    );
    setBusyIds((prev) => {
      const next = new Set(prev);
      next.delete(proposal.proposalId);
      return next;
    });
    if (outcome._tag === "Failure") {
      setLocalErrors((prev) => ({
        ...prev,
        [proposal.proposalId]: copy.spaceProposalBuildError,
      }));
    }
  };

  const handleDismiss = async (proposal: PavraSpaceProposal) => {
    if (!canDismiss || busyIds.has(proposal.proposalId)) return;
    setBusyIds((prev) => new Set(prev).add(proposal.proposalId));
    const outcome = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.pavraDismissSpaceProposal,
      {
        environmentId: props.environmentId,
        input: { threadId: props.threadId, proposalId: proposal.proposalId },
      },
      { reportFailure: false },
    );
    setBusyIds((prev) => {
      const next = new Set(prev);
      next.delete(proposal.proposalId);
      return next;
    });
    if (outcome._tag === "Failure") {
      setLocalErrors((prev) => ({
        ...prev,
        [proposal.proposalId]: copy.spaceProposalBuildError,
      }));
    }
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <ScrollPage
        gap={16}
        paddingTop={16}
        paddingBottom={28}
        paddingHorizontal={20}
        background={theme.sheet}
      >
        {proposals.length === 0 ? (
          <Text key="empty" fontSize={14} color={theme.secondary}>
            {copy.spaceProposalsTitle}
          </Text>
        ) : (
          <GroupedSection key="proposals" title={copy.spaceProposalsTitle}>
            {proposals.map((proposal) => {
              const actionMode = resolveNitroSpaceProposalActionMode(proposal, {
                busy: busyIds.has(proposal.proposalId),
              });
              const isBuilding = actionMode === "building";
              const isReady =
                actionMode === "ready_open_editor" || actionMode === "ready_without_editor";
              const isFailed =
                proposal.status === "failed" || Boolean(localErrors[proposal.proposalId]);
              const isInteractive = proposal.kind === "interactive";
              const statusLabel = isBuilding
                ? copy.spaceProposalBuilding
                : isReady
                  ? copy.spaceProposalReady
                  : isFailed
                    ? copy.spaceProposalFailed
                    : copy.spaceProposalProposed;
              return (
                <View key={proposal.proposalId} layout={{ padding: 14, gap: 8 }}>
                  <View
                    layout={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    <Text fontSize={11} fontWeight="bold" color={theme.primaryText}>
                      {isInteractive ? copy.spaceModeInteractive : copy.spaceModeMarkdown}
                    </Text>
                    <Text fontSize={11} color={theme.secondary}>
                      {statusLabel}
                    </Text>
                  </View>
                  <Text
                    fontSize={15}
                    fontWeight="semibold"
                    color={theme.foreground}
                    numberOfLines={0}
                  >
                    {proposal.title}
                  </Text>
                  <Text fontSize={13} lineHeight={19} color={theme.secondary} numberOfLines={0}>
                    {proposal.description}
                  </Text>
                  {isFailed ? (
                    <Text fontSize={12} color={theme.danger} numberOfLines={0}>
                      {localErrors[proposal.proposalId] ??
                        proposal.error ??
                        copy.spaceProposalBuildError}
                    </Text>
                  ) : null}
                  <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                    {actionMode === "building" ? (
                      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <ActivityIndicator layout={{ width: 16, height: 16 }} />
                        <Text fontSize={13} color={theme.secondary}>
                          {copy.spaceProposalBuilding}
                        </Text>
                      </View>
                    ) : actionMode === "ready_open_editor" ? (
                      <Button
                        label={copy.spaceProposalOpen}
                        tone="primary"
                        compact
                        onPress={() => {
                          navigation.replace("Thread", {
                            environmentId: props.environmentId,
                            threadId: proposal.editorThreadId!,
                            title: proposal.title,
                            subtitle: "",
                          });
                        }}
                      />
                    ) : actionMode === "ready_without_editor" ? (
                      <Text fontSize={12} fontWeight="medium" color={theme.done}>
                        {copy.spaceProposalReady}
                      </Text>
                    ) : (
                      <>
                        {canBuild ? (
                          <Button
                            label={isFailed ? copy.spaceProposalRetry : copy.spaceProposalBuild}
                            tone={isFailed ? "secondary" : "primary"}
                            compact
                            onPress={() => void handleBuild(proposal)}
                          />
                        ) : null}
                        {canDismiss ? (
                          <Button
                            label={copy.spaceProposalDismiss}
                            tone="secondary"
                            compact
                            onPress={() => void handleDismiss(proposal)}
                          />
                        ) : null}
                      </>
                    )}
                  </View>
                </View>
              );
            })}
          </GroupedSection>
        )}
      </ScrollPage>
    </View>
  );
}
