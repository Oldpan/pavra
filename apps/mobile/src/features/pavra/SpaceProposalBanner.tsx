import { useAtomValue } from "@effect/atom-react";
import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import type {
  PavraSpaceProposal,
  PavraSpaceProposalsSnapshot,
} from "@t3tools/contracts/pavraSpace";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { usePersonalChatTheme } from "./PersonalChatTheme";

const IDLE_PROPOSALS_ATOM = Atom.make(AsyncResult.initial<PavraSpaceProposalsSnapshot, never>());

export function SpaceProposalBanner({ session }: { readonly session: AssistantSession }) {
  const supported = session.interactiveSpacesSupported === true;
  const canBuild = useAtomValue(
    projectEnvironment.pavraBuildSpaceProposal.permissionAtom(session.threadRef.environmentId),
  );
  const canDismiss = useAtomValue(
    projectEnvironment.pavraDismissSpaceProposal.permissionAtom(session.threadRef.environmentId),
  );
  const proposalsAtom =
    supported && canBuild
      ? projectEnvironment.pavraSpaceProposalsAtom(session.threadRef)
      : IDLE_PROPOSALS_ATOM;
  const proposalsRes = useAtomValue(proposalsAtom);
  const buildProposal = useAtomCommand(projectEnvironment.pavraBuildSpaceProposal, {
    reportFailure: false,
  });
  const dismissProposal = useAtomCommand(projectEnvironment.pavraDismissSpaceProposal, {
    reportFailure: false,
  });
  const copy = pavraProactiveCopy(useMessages());
  const theme = usePersonalChatTheme();
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());

  if (!supported || !canBuild || proposalsRes._tag !== "Success") return null;
  const visible = proposalsRes.value.proposals.filter((p) => p.status !== "dismissed");
  if (visible.length === 0) return null;

  const handleBuild = async (proposalId: string) => {
    if (busyIds.has(proposalId)) return;
    setBusyIds((prev) => new Set(prev).add(proposalId));
    const outcome = await buildProposal({
      environmentId: session.threadRef.environmentId,
      input: { threadId: session.threadRef.threadId, proposalId },
    });
    setBusyIds((prev) => {
      const next = new Set(prev);
      next.delete(proposalId);
      return next;
    });
    if (outcome._tag !== "Success") {
      Dialog.alert(copy.spaceProposalBuildError);
    }
  };

  const handleDismiss = async (proposalId: string) => {
    if (!canDismiss || busyIds.has(proposalId)) return;
    setBusyIds((prev) => new Set(prev).add(proposalId));
    const outcome = await dismissProposal({
      environmentId: session.threadRef.environmentId,
      input: { threadId: session.threadRef.threadId, proposalId },
    });
    setBusyIds((prev) => {
      const next = new Set(prev);
      next.delete(proposalId);
      return next;
    });
    if (outcome._tag !== "Success") {
      Dialog.alert(copy.spaceProposalBuildError);
    }
  };

  const renderCard = (proposal: PavraSpaceProposal) => {
    const isBuilding = busyIds.has(proposal.proposalId) || proposal.status === "building";
    const isReady = proposal.status === "ready" && proposal.spaceId !== undefined;
    const isFailed = proposal.status === "failed";
    const isInteractive = proposal.kind === "interactive";
    const statusLabel = isBuilding
      ? copy.spaceProposalBuilding
      : isReady
        ? copy.spaceProposalReady
        : isFailed
          ? copy.spaceProposalFailed
          : copy.spaceProposalProposed;

    return (
      <View
        key={proposal.proposalId}
        className="gap-2 rounded-2xl border p-3"
        style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
      >
        <View className="flex-row items-center justify-between gap-2">
          <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
            <SymbolView
              name={isInteractive ? "square.grid.2x2" : "doc.text"}
              size={15}
              tintColorClassName={isInteractive ? "accent-primary-text" : "accent-foreground-muted"}
            />
            <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-semibold text-sm">
              {proposal.title}
            </Text>
          </View>
          <View className="flex-row items-center gap-1.5">
            <Text className="text-xs font-t3-medium text-primary-text">
              {isInteractive ? copy.spaceModeInteractive : copy.spaceModeMarkdown}
            </Text>
            <Text className="text-xs text-foreground-muted">· {statusLabel}</Text>
          </View>
        </View>

        {proposal.description ? (
          <Text numberOfLines={3} className="text-xs leading-relaxed text-foreground-secondary">
            {proposal.description}
          </Text>
        ) : null}

        {isFailed ? (
          <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
            {proposal.error ?? copy.spaceProposalBuildError}
          </Text>
        ) : null}

        <View className="flex-row flex-wrap items-center gap-2">
          {isBuilding ? (
            <View className="flex-row items-center gap-2 py-1">
              <AppActivityIndicator />
              <Text className="text-xs text-foreground-secondary">
                {copy.spaceProposalBuilding}
              </Text>
            </View>
          ) : isReady && proposal.spaceId ? (
            <>
              <Button
                size="compact"
                tone="contrast"
                label={copy.spaceProposalOpen}
                onPress={() => session.openSpace(proposal.spaceId!, { openPage: true })}
              />
              {proposal.editorThreadId ? (
                <Button
                  size="compact"
                  tone="secondary"
                  label={copy.spaceProposalOpenChat}
                  onPress={() => session.openChat(proposal.editorThreadId!)}
                />
              ) : null}
            </>
          ) : (
            <>
              <Button
                size="compact"
                tone={isFailed ? "secondary" : "contrast"}
                label={isFailed ? copy.spaceProposalRetry : copy.spaceProposalBuild}
                onPress={() => void handleBuild(proposal.proposalId)}
              />
              {canDismiss ? (
                <Button
                  size="compact"
                  tone="text"
                  label={copy.spaceProposalDismiss}
                  onPress={() => void handleDismiss(proposal.proposalId)}
                />
              ) : null}
            </>
          )}
        </View>
      </View>
    );
  };

  return <View className="gap-2 px-4 pb-2">{visible.slice(0, 3).map(renderCard)}</View>;
}
