import { useAtomValue } from "@effect/atom-react";
import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import type {
  PavraSpaceProposal,
  PavraSpaceProposalsSnapshot,
} from "@t3tools/contracts/pavraSpace";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react";
import {
  BlocksIcon,
  CheckCircle2Icon,
  FileTextIcon,
  Loader2Icon,
  MessageCircleIcon,
  RotateCcwIcon,
  LayoutGridIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";

const IDLE_PROPOSALS_ATOM = Atom.make(AsyncResult.initial<PavraSpaceProposalsSnapshot, never>());

export function SpaceProposalCard({
  proposal,
  busy = false,
  onBuild,
  onDismiss,
  onOpenSpace,
  onOpenEditor,
}: {
  readonly proposal: PavraSpaceProposal;
  readonly busy?: boolean;
  readonly onBuild: (proposalId: string) => void;
  readonly onDismiss?: (proposalId: string) => void;
  readonly onOpenSpace: (spaceId: string) => void;
  readonly onOpenEditor?: (editorThreadId: PavraSpaceProposal["editorThreadId"]) => void;
}) {
  const copy = pavraProactiveCopy(useMessages());
  const isBuilding = busy || proposal.status === "building";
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

  const statusVariant = isReady
    ? "success"
    : isFailed
      ? "error"
      : isBuilding
        ? "info"
        : "secondary";

  return (
    <article
      data-space-proposal-id={proposal.proposalId}
      className="rounded-2xl border border-border/80 bg-card/80 p-3 shadow-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {isInteractive ? (
            <LayoutGridIcon aria-hidden className="size-4 shrink-0 text-primary" />
          ) : (
            <FileTextIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          )}
          <h4 dir="auto" className="truncate text-sm font-semibold text-foreground">
            {proposal.title}
          </h4>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Badge size="sm" variant={isInteractive ? "info" : "secondary"}>
            {isInteractive ? copy.spaceModeInteractive : copy.spaceModeMarkdown}
          </Badge>
          <Badge size="sm" variant={statusVariant}>
            {statusLabel}
          </Badge>
        </div>
      </div>

      {proposal.description && (
        <p
          dir="auto"
          className="mt-1.5 text-xs leading-relaxed text-muted-foreground wrap-anywhere"
        >
          {proposal.description}
        </p>
      )}

      {isFailed && (
        <p role="alert" className="mt-1.5 text-xs text-destructive-foreground">
          {proposal.error ?? copy.spaceProposalBuildError}
        </p>
      )}

      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        {isBuilding ? (
          <Button size="xs" disabled>
            <Loader2Icon aria-hidden className="size-3.5 animate-spin" />
            {copy.spaceProposalBuilding}
          </Button>
        ) : isReady && proposal.spaceId ? (
          <>
            <Button size="xs" onClick={() => onOpenSpace(proposal.spaceId!)}>
              <CheckCircle2Icon aria-hidden className="size-3.5" />
              {copy.spaceProposalOpen}
            </Button>
            {proposal.editorThreadId && onOpenEditor && (
              <Button
                size="xs"
                variant="outline"
                onClick={() => onOpenEditor(proposal.editorThreadId)}
              >
                <MessageCircleIcon aria-hidden className="size-3.5" />
                {copy.spaceProposalOpenChat}
              </Button>
            )}
          </>
        ) : (
          <>
            <Button
              size="xs"
              variant={isFailed ? "outline" : "default"}
              onClick={() => onBuild(proposal.proposalId)}
            >
              {isFailed ? (
                <RotateCcwIcon aria-hidden className="size-3.5" />
              ) : (
                <BlocksIcon aria-hidden className="size-3.5" />
              )}
              {isFailed ? copy.spaceProposalRetry : copy.spaceProposalBuild}
            </Button>
            {onDismiss && (
              <Button
                size="xs"
                variant="ghost-muted"
                onClick={() => onDismiss(proposal.proposalId)}
              >
                <XIcon aria-hidden className="size-3.5" />
                {copy.spaceProposalDismiss}
              </Button>
            )}
          </>
        )}
      </div>
    </article>
  );
}

export function SpaceProposalBanner({ session }: { readonly session: AssistantSession }) {
  const copy = pavraProactiveCopy(useMessages());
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
      toastManager.add({ type: "error", title: copy.spaceProposalBuildError });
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
      toastManager.add({ type: "error", title: copy.spaceProposalBuildError });
    }
  };

  return (
    <section
      aria-label={copy.spaceProposalsTitle}
      className="mx-auto flex w-full max-w-2xl shrink-0 flex-col gap-2 px-3 pb-2"
    >
      {visible.slice(0, 3).map((proposal) => (
        <SpaceProposalCard
          key={proposal.proposalId}
          proposal={proposal}
          busy={busyIds.has(proposal.proposalId)}
          onBuild={(id) => void handleBuild(id)}
          {...(canDismiss ? { onDismiss: (id: string) => void handleDismiss(id) } : {})}
          onOpenSpace={(spaceId) => session.openSpace(spaceId, { openPage: true })}
          onOpenEditor={(editorThreadId) => {
            if (editorThreadId) session.openChat(editorThreadId);
          }}
        />
      ))}
    </section>
  );
}
