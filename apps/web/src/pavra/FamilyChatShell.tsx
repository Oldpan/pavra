import type {
  FamilyChatController,
  FamilyChatSnapshot,
} from "@t3tools/client-runtime/pavra/familyChatStore";
import type { PavraFamilyRoomId } from "@t3tools/contracts/pavraFamilyChat";
import {
  pavraFamilyChatConnectionLabel,
  pavraFamilyChatErrorMessage,
} from "@t3tools/shared/pavra/familyChatCopy";
import { T, useMessages } from "gt-react";
import { MessageCircleIcon, ShieldAlertIcon } from "lucide-react";
import { useState } from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { FamilyChatCreateDialog, type FamilyChatCreateDialogMode } from "./FamilyChatCreateDialog";
import { FamilyChatRoomInfoSheet } from "./FamilyChatRoomInfoSheet";
import { FamilyChatRoomList } from "./FamilyChatRoomList";
import { FamilyChatRoomView } from "./FamilyChatRoomView";

export interface FamilyChatShellProps {
  readonly role: "member" | "owner";
  readonly controller: FamilyChatController | null;
  readonly snapshot: FamilyChatSnapshot;
  readonly selectedRoomId: PavraFamilyRoomId | null;
  readonly onSelectRoom: (roomId: PavraFamilyRoomId | null) => void;
  readonly listTitle?: string;
}

export function FamilyChatShell({
  role,
  controller,
  snapshot,
  selectedRoomId,
  onSelectRoom,
  listTitle,
}: FamilyChatShellProps) {
  const m = useMessages();
  const [infoOpen, setInfoOpen] = useState(false);
  const [createDialog, setCreateDialog] = useState<FamilyChatCreateDialogMode | null>(null);

  if (!snapshot.chatSupported || snapshot.connectionState === "unsupported") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="w-full max-w-md">
          <Alert variant="info">
            <AlertTitle>
              <T>Family chat requires an updated coordinator</T>
            </AlertTitle>
            <AlertDescription>{pavraFamilyChatConnectionLabel("unsupported", m)}</AlertDescription>
          </Alert>
        </div>
      </div>
    );
  }

  if (snapshot.connectionState === "revoked") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="w-full max-w-md">
          <Alert variant="warning">
            <ShieldAlertIcon aria-hidden />
            <AlertTitle>
              <T>Access revoked</T>
            </AlertTitle>
            <AlertDescription>{pavraFamilyChatConnectionLabel("revoked", m)}</AlertDescription>
          </Alert>
        </div>
      </div>
    );
  }

  if (controller === null) {
    return (
      <div
        role="status"
        className="flex min-h-0 flex-1 items-center justify-center gap-2 p-6 text-sm text-muted-foreground"
      >
        <Spinner className="size-4" />
        <T>Connecting to family chat…</T>
      </div>
    );
  }

  if (!snapshot.synced && snapshot.syncing && snapshot.roomIds.length === 0) {
    return (
      <div
        role="status"
        className="flex min-h-0 flex-1 items-center justify-center gap-2 p-6 text-sm text-muted-foreground"
      >
        <Spinner className="size-4" />
        <T>Loading family chats…</T>
      </div>
    );
  }

  if (!snapshot.synced && snapshot.syncErrorCode !== null && snapshot.roomIds.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="w-full max-w-md">
          <Alert variant="error">
            <AlertTitle>
              <T>Could not load family chats</T>
            </AlertTitle>
            <AlertDescription>
              {pavraFamilyChatErrorMessage(snapshot.syncErrorCode, m)}
            </AlertDescription>
            <AlertAction>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => void controller.sync()}
              >
                <T>Retry</T>
              </Button>
            </AlertAction>
          </Alert>
        </div>
      </div>
    );
  }

  const activeRoom = selectedRoomId !== null ? (snapshot.roomsById[selectedRoomId] ?? null) : null;
  const activeDetail = activeRoom !== null ? snapshot.roomDetailsById[activeRoom.id] : undefined;

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <aside
        aria-label={listTitle}
        className={cn(
          "min-h-0 w-full shrink-0 border-border/80 md:w-72 md:border-e lg:w-80",
          activeRoom !== null ? "hidden md:flex md:flex-col" : "flex flex-col",
        )}
      >
        <FamilyChatRoomList
          snapshot={snapshot}
          selectedRoomId={activeRoom?.id ?? null}
          {...(listTitle !== undefined ? { title: listTitle } : {})}
          onSelectRoom={(roomId) => {
            setInfoOpen(false);
            onSelectRoom(roomId);
          }}
          onStartNewDm={() => setCreateDialog({ kind: "dm" })}
          onStartNewGroup={() => setCreateDialog({ kind: "group" })}
        />
      </aside>

      <section
        className={cn(
          "min-h-0 min-w-0 flex-1 flex-col",
          activeRoom !== null ? "flex" : "hidden md:flex",
        )}
      >
        {activeRoom !== null ? (
          <FamilyChatRoomView
            key={activeRoom.id}
            role={role}
            room={activeRoom}
            detail={activeDetail}
            controller={controller}
            snapshot={snapshot}
            showMobileBack
            onBack={() => {
              setInfoOpen(false);
              onSelectRoom(null);
            }}
            onOpenInfo={() => setInfoOpen(true)}
            onStartTopicFromMessage={(seedMessage) =>
              setCreateDialog({
                kind: "topic",
                sourceRoom: activeRoom,
                seedMessage,
              })
            }
          />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <span
              aria-hidden
              className="inline-flex size-12 items-center justify-center rounded-2xl border border-border/80 bg-muted/40 text-muted-foreground"
            >
              <MessageCircleIcon className="size-6" />
            </span>
            <div className="max-w-sm space-y-1">
              <p className="text-sm font-medium text-foreground">
                <T>Select a conversation</T>
              </p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                <T>Choose a family chat on the left, or start a new direct message or group.</T>
              </p>
            </div>
          </div>
        )}
      </section>

      {activeRoom !== null ? (
        <FamilyChatRoomInfoSheet
          open={infoOpen}
          role={role}
          room={activeRoom}
          detail={activeDetail}
          controller={controller}
          snapshot={snapshot}
          onStartTopic={() => setCreateDialog({ kind: "topic", sourceRoom: activeRoom })}
          onSelectRoom={(roomId) => onSelectRoom(roomId)}
          onLeftRoom={() => onSelectRoom(null)}
          onClose={() => setInfoOpen(false)}
        />
      ) : null}

      {createDialog !== null ? (
        <FamilyChatCreateDialog
          mode={createDialog}
          role={role}
          controller={controller}
          snapshot={snapshot}
          onCreated={(roomId) => onSelectRoom(roomId)}
          onClose={() => setCreateDialog(null)}
        />
      ) : null}
    </div>
  );
}
