import { PAVRA } from "@t3tools/shared/pavraIdentity";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isPavraPersonalThread } from "@t3tools/contracts/pavraAssistant";
import { useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  EllipsisIcon,
  EqualIcon,
  PanelLeftCloseIcon,
  PanelLeftIcon,
  SearchIcon,
  Share2Icon,
} from "lucide-react";
import type { MouseEvent as ReactMouseEvent, RefObject } from "react";

import { useAssistantSession } from "./AssistantActions";
import { useAssistantAttention } from "./useAssistantAttention";
import { AssistantAvatar } from "./AssistantAvatar";
import { ASSISTANT_DESKTOP_MEDIA_QUERY, ASSISTANT_NAV_PANEL_ID } from "./assistantPanelState";
import { useFamilyShareAction } from "./FamilyShareExcerptDialog";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { GuestShareIndicator } from "~/components/chat/GuestShareControls";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useMediaQuery } from "~/hooks/useMediaQuery";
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
  const session = useAssistantSession();
  const isDesktop = useMediaQuery(ASSISTANT_DESKTOP_MEDIA_QUERY);
  const openFamilyShare = useFamilyShareAction();
  const canShareToFamily =
    openFamilyShare !== null && isPavraPersonalThread(activeThreadRef.threadId);
  const displayName = actions.displayName.trim() || PAVRA.name;
  const copy = pavraWorkspaceCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const isSideChat =
    session !== null && session.threadRef.threadId !== session.workspace.mainThreadId;
  const attention = useAssistantAttention();
  const attentionLabel = attention ? gt`Needs review (${{ count: attention }})` : undefined;
  const activityCopy = pavraActivityCopy(m);
  const trimmedTitle = actions.chatTitle ?? "";
  const showSideChatTitle = trimmedTitle.length > 0;
  const drawerOpen = actions.drawerOpen === true;
  const drawerLabel = drawerOpen
    ? gt`Close ${{ name: displayName }} menu`
    : gt`Open ${{ name: displayName }} menu`;
  const navContextLabel =
    actions.activeSpaceTitle?.trim() || (showSideChatTitle ? copy.sideChats : copy.main);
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
      className={cn(
        "grid min-w-0 flex-1 items-center gap-1 sm:h-full sm:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_minmax(0,1fr)] sm:gap-2",
        isSideChat
          ? "grid-cols-[4.75rem_minmax(0,1fr)_4.75rem]"
          : "grid-cols-[3rem_minmax(0,1fr)_3rem]",
      )}
      onContextMenu={onHeaderContextMenu}
    >
      <div className="@container/nav-toggle flex min-w-0 items-center justify-start gap-1 sm:h-[var(--pavra-titlebar-rail-height,52px)] sm:self-start">
        {isDesktop ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="sm"
                variant={drawerOpen ? "secondary" : "ghost"}
                className="max-w-full min-w-0"
                data-pavra-nav-toggle=""
                aria-label={drawerLabel}
                aria-expanded={drawerOpen}
                aria-controls={drawerOpen ? ASSISTANT_NAV_PANEL_ID : undefined}
                onClick={actions.openDrawer}
              />
            }
            label={drawerLabel}
            side="bottom"
          >
            {drawerOpen ? (
              <PanelLeftCloseIcon aria-hidden="true" />
            ) : (
              <PanelLeftIcon aria-hidden="true" />
            )}
            <span
              dir={textDirection(navContextLabel)}
              className="hidden min-w-0 truncate @[7rem]/nav-toggle:inline"
            >
              {navContextLabel}
            </span>
          </SharedTooltipTrigger>
        ) : (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm-pill"
                variant="secondary"
                data-pavra-nav-toggle=""
                aria-label={drawerLabel}
                aria-expanded={drawerOpen}
                onClick={actions.openDrawer}
              />
            }
            label={drawerLabel}
            side="bottom"
          >
            <EqualIcon aria-hidden="true" />
          </SharedTooltipTrigger>
        )}
        {isSideChat && session && (
          <span className="inline-flex">
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size={isDesktop ? "xs" : "icon-sm-pill"}
                  variant="ghost-muted"
                  aria-label={pcopy.backToMainChat}
                  onClick={() => session.openChat(session.workspace.mainThreadId)}
                />
              }
              label={pcopy.backToMainChat}
              side="bottom"
            >
              <ArrowLeftIcon aria-hidden="true" />
              {isDesktop && (
                <span className="hidden min-w-0 truncate @[13rem]/nav-toggle:inline">
                  {pcopy.backToMainChat}
                </span>
              )}
            </SharedTooltipTrigger>
          </span>
        )}
      </div>

      {/* Center on the chat column despite asymmetric window controls. The grid cell caps the title width. */}
      <div className="@container flex min-w-0 items-center justify-center sm:h-full">
        <button
          type="button"
          aria-label={avatarLabel + " · " + (trimmedTitle || displayName)}
          aria-description={attentionLabel}
          onClick={onAvatarClick}
          className={cn(
            "group inline-flex min-h-11 max-w-full min-w-0 cursor-pointer items-center rounded-2xl outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:absolute sm:top-1/2 sm:left-1/2 sm:max-w-[100cqi] sm:-translate-x-1/2 sm:-translate-y-1/2",
            actions.compactHeader ? "gap-1.5 sm:min-h-9" : "flex-col",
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
          "flex min-w-0 shrink-0 items-center justify-end gap-0.5 sm:h-[var(--pavra-titlebar-rail-height,52px)] sm:self-start sm:gap-1",
          rightPanelOpen ? "sm:pr-10" : "sm:pr-25",
        )}
      >
        <GuestShareIndicator threadRef={activeThreadRef} />
        {canShareToFamily ? (
          <span className="hidden sm:inline-flex">
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size={isDesktop ? "icon-sm" : "icon-sm-pill"}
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
          </span>
        ) : null}
        {onFindInThread ? (
          <span className="hidden sm:inline-flex">
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size={isDesktop ? "icon-sm" : "icon-sm-pill"}
                  variant="ghost-muted"
                  aria-label={actions.compactHeader ? pcopy.searchPavra : gt`Find in thread`}
                  onClick={() => {
                    if (actions.compactHeader && actions.openQuickSearch) {
                      actions.openQuickSearch();
                      return;
                    }
                    actions.showChatTab?.();
                    onFindInThread(activeThreadRef);
                  }}
                />
              }
              label={actions.compactHeader ? pcopy.searchPavra : gt`Find in thread`}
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
              size={isDesktop ? "icon-sm" : "icon-sm-pill"}
              variant={isDesktop ? "ghost-muted" : "secondary"}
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
