import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { isPavraPersonalThread, type ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { EllipsisIcon, EqualIcon, SearchIcon, Share2Icon } from "lucide-react";
import type { MouseEvent as ReactMouseEvent, RefObject } from "react";

import { useAssistantAttention } from "./useAssistantAttention";
import { AssistantAvatar } from "./AssistantAvatar";
import { useFamilyShareAction } from "./FamilyShareExcerptDialog";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { GuestShareIndicator } from "~/components/chat/GuestShareControls";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import type { useAssistantActions } from "~/pavra/AssistantActions";
import { textDirection } from "~/textDirection";

type AssistantActions = NonNullable<ReturnType<typeof useAssistantActions>>;

export interface PersonalChatHeaderProps {
  readonly actions: AssistantActions;
  readonly activeThreadRef: ScopedThreadRef;
  readonly activeThreadTitle: string;
  readonly rightPanelOpen: boolean;
  readonly actionMenuButtonRef: RefObject<HTMLButtonElement | null>;
  readonly onOpenActionMenu: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  readonly onHeaderContextMenu: (event: ReactMouseEvent) => void;
  readonly onFindInThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
}

export function PersonalChatHeader({
  actions,
  activeThreadRef,
  activeThreadTitle,
  rightPanelOpen,
  actionMenuButtonRef,
  onOpenActionMenu,
  onHeaderContextMenu,
  onFindInThread,
}: PersonalChatHeaderProps) {
  const gt = useGT();
  const m = useMessages();
  const openFamilyShare = useFamilyShareAction();
  const canShareToFamily =
    openFamilyShare !== null && isPavraPersonalThread(activeThreadRef.threadId);
  const displayName = actions.displayName.trim() || PAVRA.name;
  const copy = pavraWorkspaceCopy(m);
  const attention = useAssistantAttention();
  const attentionLabel = attention ? gt`Needs review (${{ count: attention }})` : undefined;
  const activityCopy = pavraActivityCopy(m);
  const trimmedTitle = actions.chatTitle ?? "";
  const showSideChatTitle = trimmedTitle.length > 0;
  const drawerLabel = gt`Open ${{ name: displayName }} menu`;
  const avatarLabel = actions.openActivity
    ? activityCopy.status
    : showSideChatTitle
      ? copy.editChat
      : copy.rename;
  const badge = attention > 0 && (
    <span
      aria-hidden="true"
      className={cn(
        "absolute grid place-items-center rounded-full bg-primary px-1 font-semibold text-primary-foreground tabular-nums ring-2 ring-background",
        actions.compactHeader
          ? "-end-1.5 -top-1.5 min-h-4 min-w-4 text-2xs"
          : "-end-2 -top-0.5 min-h-5 min-w-5 text-xs",
      )}
    >
      {attention > 99 ? "99+" : attention}
    </span>
  );
  const onAvatarClick = actions.openActivity ?? actions.editIdentity;

  return (
    <div
      data-pavra-personal-header="true"
      data-pavra-reading={actions.compactHeader || undefined}
      className="grid min-w-0 flex-1 grid-cols-[3rem_minmax(0,1fr)_3rem] items-center gap-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_minmax(0,1fr)] sm:gap-2"
      onContextMenu={onHeaderContextMenu}
    >
      <div className="flex min-w-0 shrink-0 items-center justify-start">
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-sm-pill"
              variant="secondary"
              aria-label={drawerLabel}
              onClick={actions.openDrawer}
            />
          }
          label={drawerLabel}
          side="bottom"
        >
          <EqualIcon aria-hidden="true" />
        </SharedTooltipTrigger>
      </div>

      {/* Center on the chat column despite asymmetric window controls. The grid cell caps the title width. */}
      <div className="@container flex min-w-0 items-center justify-center">
        <button
          type="button"
          aria-label={avatarLabel + " · " + (trimmedTitle || displayName)}
          aria-description={attentionLabel}
          onClick={onAvatarClick}
          className={cn(
            "group inline-flex min-h-11 max-w-full min-w-0 cursor-pointer items-center rounded-2xl outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:absolute sm:left-1/2 sm:max-w-[100cqi] sm:-translate-x-1/2",
            actions.compactHeader ? "gap-1.5" : "flex-col",
          )}
        >
          <span className="relative shrink-0">
            <AssistantAvatar
              className={cn(
                "motion-safe:transition-[width,height,border-radius] motion-safe:duration-200",
                actions.compactHeader
                  ? "size-8 rounded-lg"
                  : "size-15 rounded-2xl sm:size-12 sm:rounded-xl",
              )}
            />
            {!actions.compactHeader && badge}
          </span>
          <span
            className={cn(
              "relative flex max-w-full min-w-0 items-baseline gap-1 rounded-full bg-secondary ring-2 ring-background px-3 py-1 text-base leading-5 font-semibold motion-safe:transition-[padding,margin,background-color] motion-safe:duration-200 sm:py-0.5 sm:text-sm group-hover:bg-accent dark:bg-white/15 dark:group-hover:bg-white/20",
              actions.compactHeader ? "px-2 text-sm" : "-mt-0.5",
              actions.compactHeader && attention > 0 && "pe-4",
            )}
          >
            <span
              className={cn(
                "min-w-0 truncate",
                showSideChatTitle && "max-w-[55%] shrink-0",
                actions.compactHeader && "max-[360px]:max-w-full",
              )}
            >
              {displayName}
            </span>
            {showSideChatTitle ? (
              <>
                <span
                  aria-hidden
                  className={cn(
                    "shrink-0 opacity-50",
                    actions.compactHeader && "max-[360px]:hidden",
                  )}
                >
                  ·
                </span>
                <span
                  dir={textDirection(trimmedTitle)}
                  className={cn(
                    "min-w-0 truncate text-xs font-normal text-foreground/75",
                    actions.compactHeader && "max-[360px]:hidden",
                  )}
                >
                  {trimmedTitle}
                </span>
              </>
            ) : null}
            {actions.compactHeader && badge}
          </span>
        </button>
      </div>

      <div
        className={cn(
          "flex min-w-0 shrink-0 items-center justify-end gap-0.5 sm:gap-1",
          rightPanelOpen ? "sm:pr-10" : "sm:pr-25",
        )}
      >
        <GuestShareIndicator threadRef={activeThreadRef} />
        {canShareToFamily ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm-pill"
                variant="ghost-muted"
                aria-label={gt`Share to family topic`}
                onClick={() =>
                  openFamilyShare({
                    threadId: activeThreadRef.threadId,
                    initialTitle: trimmedTitle || activeThreadTitle,
                  })
                }
              />
            }
            label={gt`Share to family topic`}
            side="bottom"
          >
            <Share2Icon aria-hidden="true" />
          </SharedTooltipTrigger>
        ) : null}
        {onFindInThread ? (
          <span className="hidden md:inline-flex">
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm-pill"
                  variant="ghost-muted"
                  aria-label={gt`Find in thread`}
                  onClick={() => onFindInThread(activeThreadRef)}
                />
              }
              label={gt`Find in thread`}
              side="bottom"
            >
              <SearchIcon aria-hidden="true" />
            </SharedTooltipTrigger>
          </span>
        ) : null}
        <SharedTooltipTrigger
          render={
            <Button
              ref={actionMenuButtonRef}
              type="button"
              size="icon-sm-pill"
              variant="secondary"
              aria-label={gt`Thread actions for ${{ title: activeThreadTitle }}`}
              aria-haspopup="menu"
              onClick={onOpenActionMenu}
            />
          }
          label={gt`Thread actions for ${{ title: activeThreadTitle }}`}
          side="bottom"
        >
          <EllipsisIcon aria-hidden="true" />
        </SharedTooltipTrigger>
      </div>
    </div>
  );
}
