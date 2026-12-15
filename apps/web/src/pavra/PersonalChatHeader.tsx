import { PAVRA } from "@t3tools/shared/pavraIdentity";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { EllipsisIcon, MenuIcon, SearchIcon } from "lucide-react";
import type { MouseEvent as ReactMouseEvent, RefObject } from "react";

import { AssistantAvatar } from "./AssistantAvatar";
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
  const displayName = actions.displayName.trim() || PAVRA.name;
  const copy = pavraWorkspaceCopy(m);
  const activityCopy = pavraActivityCopy(m);
  const trimmedTitle = actions.chatTitle ?? "";
  const showSideChatTitle = trimmedTitle.length > 0;
  const drawerLabel = gt`Open ${{ name: displayName }} menu`;
  const avatarLabel = actions.openActivity
    ? activityCopy.status
    : showSideChatTitle
      ? copy.editChat
      : copy.rename;
  const onAvatarClick = actions.openActivity ?? actions.editIdentity;

  return (
    <div
      data-pavra-personal-header="true"
      className="grid min-w-0 flex-1 grid-cols-[2.75rem_minmax(0,1fr)_2.75rem] items-center gap-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_minmax(0,1fr)] sm:gap-2"
      onContextMenu={onHeaderContextMenu}
    >
      <div className="flex min-w-0 shrink-0 items-center justify-start">
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-sm-pill"
              variant="outline"
              aria-label={drawerLabel}
              onClick={actions.openDrawer}
            />
          }
          label={drawerLabel}
          side="bottom"
        >
          <MenuIcon aria-hidden="true" />
        </SharedTooltipTrigger>
      </div>

      <div className="flex min-w-0 items-center justify-center">
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={avatarLabel + " · " + (trimmedTitle || displayName)}
              onClick={onAvatarClick}
              className="group inline-flex min-h-11 max-w-full min-w-0 cursor-pointer flex-col items-center rounded-2xl outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
          label={avatarLabel}
          side="bottom"
        >
          <AssistantAvatar className="size-13 rounded-2xl sm:size-12 sm:rounded-xl" />
          <span className="relative -mt-0.5 flex max-w-full min-w-0 items-baseline gap-1 rounded-full bg-secondary ring-2 ring-background px-3 py-0.5 text-sm leading-5 font-semibold group-hover:bg-accent dark:bg-white/15 dark:group-hover:bg-white/20">
            <span className={cn("min-w-0 truncate", showSideChatTitle && "max-w-[55%] shrink-0")}>
              {displayName}
            </span>
            {showSideChatTitle ? (
              <>
                <span aria-hidden className="shrink-0 opacity-50">
                  ·
                </span>
                <span
                  dir={textDirection(trimmedTitle)}
                  className="min-w-0 truncate text-xs font-normal text-foreground/75"
                >
                  {trimmedTitle}
                </span>
              </>
            ) : null}
          </span>
        </SharedTooltipTrigger>
      </div>

      <div
        className={cn(
          "flex min-w-0 shrink-0 items-center justify-end gap-0.5 sm:gap-1",
          rightPanelOpen ? "sm:pr-10" : "sm:pr-25",
        )}
      >
        <GuestShareIndicator threadRef={activeThreadRef} />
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
              variant="outline"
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
