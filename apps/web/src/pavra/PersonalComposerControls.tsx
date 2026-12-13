import { T, useGT } from "gt-react";
import { FileIcon, FolderIcon, PlusIcon } from "lucide-react";

import { composerFloatingLayerProps } from "~/components/chat/composerEventScope";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

const CAPSULE_ATTACH_BUTTON_CLASS_NAME =
  "relative flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground/[0.06] text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.11] hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:left-1/2 pointer-coarse:after:top-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:-translate-y-1/2 sm:size-8 dark:bg-white/[0.08] dark:hover:bg-white/[0.14]";

export function PersonalComposerAttachButton({
  onOpenPicker,
  onPickFolder,
}: {
  readonly onOpenPicker: () => void;
  readonly onPickFolder?: (() => void) | undefined;
}) {
  const gt = useGT();
  const icon = <PlusIcon aria-hidden="true" className="size-4.5 sm:size-4" />;

  if (onPickFolder === undefined) {
    return (
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            data-chat-composer-collapsed-controls="true"
            onPointerDown={(event) => event.preventDefault()}
            onClick={onOpenPicker}
            aria-label={gt`Attach files`}
            className={CAPSULE_ATTACH_BUTTON_CLASS_NAME}
          />
        }
        label={
          <>
            <T>Attach files</T>
          </>
        }
      >
        {icon}
      </SharedTooltipTrigger>
    );
  }

  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <button
                type="button"
                data-chat-composer-collapsed-controls="true"
                aria-label={gt`Attach files or a folder`}
                className={CAPSULE_ATTACH_BUTTON_CLASS_NAME}
              />
            }
          />
        }
        label={
          <>
            <T>Attach files or a folder</T>
          </>
        }
      >
        {icon}
      </SharedTooltipTrigger>
      <MenuPopup align="start" {...composerFloatingLayerProps}>
        <MenuItem onClick={onOpenPicker}>
          <FileIcon />
          <T context="attach menu item, opens a file picker">Files…</T>
        </MenuItem>
        <MenuItem onClick={onPickFolder}>
          <FolderIcon />
          <T context="attach menu item, opens a folder picker">Folder…</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
