import { isLocalWorkspaceMessage } from "@t3tools/client-runtime/pavra/workspace";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { isPavraPersonalThread } from "@t3tools/contracts/pavraAssistant";
import { PavraReaction } from "@t3tools/contracts/pavraWorkspace";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { T, useGT, useMessages } from "gt-react";
import { BookmarkIcon, Share2Icon, SmilePlusIcon } from "lucide-react";
import { use, useEffect, useRef, useState, type CSSProperties } from "react";

import { TimelineRowActivityCtx } from "~/components/chat/timelineRowContext";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { useAssistantSession, type useAssistantActions } from "~/pavra/AssistantActions";
import type { ChatMessage } from "~/types";
import { useFamilyShareAction } from "./FamilyShareExcerptDialog";

type AssistantActions = NonNullable<ReturnType<typeof useAssistantActions>>;

export const PERSONAL_ASSISTANT_BUBBLE_CLASS_NAME =
  "min-w-0 max-w-[92%] sm:max-w-[85%] rounded-3xl bg-card px-3.5 py-2.5 text-foreground shadow-2xs ring-1 ring-inset ring-border/75 sm:px-4 sm:py-3 dark:bg-foreground/12 dark:shadow-none dark:ring-0";

const BURST_DOTS = [
  { x: "-18px", y: "-14px", color: "#60A5FA" },
  { x: "0px", y: "-22px", color: "#F472B6" },
  { x: "18px", y: "-14px", color: "#FBBF24" },
  { x: "16px", y: "10px", color: "#34D399" },
  { x: "-4px", y: "18px", color: "#A78BFA" },
  { x: "-16px", y: "10px", color: "#FB7185" },
] as const;

export function canReactToPersonalAssistantMessage(input: {
  readonly threadId: ThreadId | undefined;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem | undefined;
  readonly message: Pick<ChatMessage, "id" | "role" | "streaming" | "text">;
  readonly text: string;
}): boolean {
  if (input.threadId === undefined || !isPavraPersonalThread(input.threadId)) return false;
  if (input.message.role !== "assistant" || input.message.streaming) return false;
  if (input.text.trim().length === 0) return false;
  return (
    input.projectedItem?.item.type === "assistant_message" &&
    isLocalWorkspaceMessage(input.projectedItem, input.threadId)
  );
}

export function PersonalMessageReactionMenu({
  actions,
  message,
  text,
  timestampLabel,
  overlap = false,
}: {
  readonly actions: AssistantActions;
  readonly message: Pick<ChatMessage, "id" | "runId">;
  readonly text: string;
  readonly timestampLabel?: string;
  readonly overlap?: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const latestRunId = use(TimelineRowActivityCtx)?.latestRunId ?? null;
  const session = useAssistantSession();
  const openFamilyShare = useFamilyShareAction();
  const messageId = message.id;
  const activeReaction = actions.reactionFor(messageId);
  const burstTimerRef = useRef<number | null>(null);
  const [burstId, setBurstId] = useState<number | null>(null);
  const saved = actions.isSaved(messageId);
  const copy = pavraWorkspaceCopy(useMessages());
  const canShareToFamily =
    openFamilyShare !== null &&
    session !== null &&
    isPavraPersonalThread(session.threadRef.threadId);
  const triggerLabel =
    activeReaction !== null ? gt`Reaction: ${{ reaction: activeReaction }}` : gt`Add a reaction`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clears any pending one-shot burst timer on unmount.
  useEffect(() => {
    return () => {
      if (burstTimerRef.current !== null) {
        window.clearTimeout(burstTimerRef.current);
      }
    };
  }, []);

  const triggerBurst = () => {
    if (burstTimerRef.current !== null) {
      window.clearTimeout(burstTimerRef.current);
    }
    setBurstId((current) => (current ?? 0) + 1);
    burstTimerRef.current = window.setTimeout(() => {
      burstTimerRef.current = null;
      setBurstId(null);
    }, 360);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <button
                type="button"
                data-pavra-reaction-trigger="true"
                data-pavra-reaction-value={activeReaction ?? undefined}
                data-pavra-reaction-pop={activeReaction !== null ? "" : undefined}
                aria-label={triggerLabel}
                aria-haspopup="dialog"
                className={cn(
                  "relative inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full border outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:left-1/2 pointer-coarse:after:top-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:-translate-y-1/2",
                  !open &&
                    !saved &&
                    activeReaction === null &&
                    message.runId !== latestRunId &&
                    "opacity-0 group-hover/assistant:opacity-100 group-focus-within/assistant:opacity-100 pointer-coarse:opacity-100",
                  activeReaction !== null
                    ? overlap
                      ? "h-7 min-w-9 border-2 border-background bg-card px-2 text-sm leading-none shadow-xs hover:bg-accent/70 dark:bg-message dark:hover:bg-white/[0.14]"
                      : "h-6 border-border/80 bg-card px-2 text-sm leading-none shadow-2xs hover:bg-accent/70 dark:border-white/12 dark:bg-message dark:shadow-none dark:hover:bg-white/[0.12]"
                    : "size-6 border-transparent text-muted-foreground/65 hover:border-border/60 hover:bg-accent/70 hover:text-foreground data-popup-open:bg-accent data-popup-open:text-foreground",
                )}
              />
            }
          />
        }
        label={triggerLabel}
        side="top"
      >
        {activeReaction !== null ? (
          <>
            <span key={activeReaction} data-pavra-reaction-emoji="" aria-hidden="true">
              {activeReaction}
            </span>
            {burstId !== null ? (
              <span
                key={burstId}
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 flex items-center justify-center overflow-visible"
              >
                {BURST_DOTS.map((dot, index) => (
                  <span
                    // oxlint-disable-next-line react/no-array-index-key -- Static 6-dot radial burst.
                    key={index}
                    data-pavra-reaction-burst-dot=""
                    className="absolute size-1.5 rounded-full"
                    style={
                      {
                        backgroundColor: dot.color,
                        "--pavra-burst-x": dot.x,
                        "--pavra-burst-y": dot.y,
                      } as CSSProperties
                    }
                  />
                ))}
              </span>
            ) : null}
          </>
        ) : (
          <SmilePlusIcon aria-hidden="true" className="size-3.5" />
        )}
      </SharedTooltipTrigger>
      <PopoverPopup align="start" side="top" sideOffset={6} padding="none" touchBackdrop>
        {timestampLabel ? (
          <div className="border-b border-border/70 px-3 py-1.5 text-center text-2xs font-medium text-muted-foreground tabular-nums">
            {timestampLabel}
          </div>
        ) : null}
        <div
          role="group"
          aria-label={gt`Reactions`}
          className="flex items-center gap-0.5 p-1"
          data-pavra-reaction-menu="true"
        >
          {PavraReaction.literals.map((emoji) => {
            const selected = activeReaction === emoji;
            return (
              <button
                key={emoji}
                type="button"
                aria-pressed={selected}
                aria-label={
                  selected
                    ? gt`Remove ${{ reaction: emoji }} reaction`
                    : gt`React with ${{ reaction: emoji }}`
                }
                onClick={() => {
                  setOpen(false);
                  if (!selected) triggerBurst();
                  actions.react({
                    messageId,
                    reaction: selected ? null : emoji,
                  });
                }}
                className={cn(
                  "flex size-11 cursor-pointer items-center justify-center rounded-full text-2xl leading-none outline-none motion-safe:transition-[background-color,transform] motion-safe:hover:scale-110 hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:size-9 sm:text-xl",
                  selected &&
                    "bg-accent ring-1 ring-inset ring-border/80 dark:bg-white/14 dark:ring-white/15 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
                )}
              >
                <span data-pavra-reaction-emoji="" aria-hidden="true">
                  {emoji}
                </span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          aria-pressed={saved}
          className={cn(
            "flex min-h-11 w-full cursor-pointer items-center justify-center gap-2 border-t border-border px-3 py-2 text-sm hover:bg-accent",
            !canShareToFamily && "rounded-b-xl",
          )}
          onClick={() => {
            setOpen(false);
            actions.toggleSave(messageId, text);
          }}
        >
          <BookmarkIcon className="size-4" fill={saved ? "currentColor" : "none"} />
          {saved ? copy.unlike : copy.saveExcerpt}
        </button>
        {canShareToFamily ? (
          <button
            type="button"
            className="flex min-h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-b-xl border-t border-border px-3 py-2 text-sm hover:bg-accent"
            onClick={() => {
              setOpen(false);
              openFamilyShare({
                threadId: session.threadRef.threadId,
                initialTitle: actions.chatTitle ?? undefined,
                initialMessageId: messageId,
                initialExcerptText: text,
              });
            }}
          >
            <Share2Icon aria-hidden className="size-4" />
            <T>Share to family topic</T>
          </button>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
