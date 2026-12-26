import type {
  FamilyChatResolvedRoom,
  FamilyChatSnapshot,
} from "@t3tools/client-runtime/pavra/familyChatStore";
import type { PavraFamilyRoomId } from "@t3tools/contracts/pavraFamilyChat";
import {
  pavraFamilyChatConnectionLabel,
  pavraFamilyChatCopy,
  pavraFamilyChatRoomKindLabel,
} from "@t3tools/shared/pavra/familyChatCopy";
import { T, useGT, useMessages } from "gt-react";
import {
  AlertCircleIcon,
  BotIcon,
  CpuIcon,
  HashIcon,
  MessageSquarePlusIcon,
  PlusIcon,
  UsersIcon,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { AssistantAvatar } from "./AssistantAvatar";
import {
  filterFamilyRooms,
  resolveFamilyRoomAvatar,
  resolveFamilyRoomDisplayTitle,
  type FamilyRoomFilter,
} from "./familyLogic";
import { FamilyAvatarBadge } from "./FamilySharedUi";

export interface FamilyChatRoomListProps {
  readonly snapshot: FamilyChatSnapshot;
  readonly selectedRoomId: PavraFamilyRoomId | null;
  readonly onSelectRoom: (roomId: PavraFamilyRoomId) => void;
  readonly onStartNewDm: () => void;
  readonly onStartNewGroup: () => void;
  readonly title?: string;
}

function RoomAvatar({
  room,
  snapshot,
}: {
  readonly room: FamilyChatResolvedRoom;
  readonly snapshot: FamilyChatSnapshot;
}) {
  const descriptor = resolveFamilyRoomAvatar(room, snapshot.selfActorId, snapshot.directoryById);
  if (descriptor.kind === "pavra") {
    return <AssistantAvatar className="size-10 shrink-0 rounded-full" />;
  }
  if (descriptor.kind === "actor") {
    return <FamilyAvatarBadge avatar={descriptor.avatar} size="md" />;
  }
  return (
    <span
      aria-hidden
      className="inline-flex size-10 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted/60 text-muted-foreground"
    >
      {descriptor.kind === "topic" ? (
        <HashIcon className="size-4" />
      ) : (
        <UsersIcon className="size-4" />
      )}
    </span>
  );
}

export function FamilyChatRoomList({
  snapshot,
  selectedRoomId,
  onSelectRoom,
  onStartNewDm,
  onStartNewGroup,
  title,
}: FamilyChatRoomListProps) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [filter, setFilter] = useState<FamilyRoomFilter>("all");

  const allRooms = snapshot.roomIds
    .map((id) => snapshot.roomsById[id])
    .filter((room): room is FamilyChatResolvedRoom => room !== undefined);
  const visibleRooms = filterFamilyRooms(allRooms, filter);
  const canCreate = snapshot.connectionState === "connected" && snapshot.directory.length > 0;
  const showConnectionBadge =
    snapshot.connectionState === "connecting" ||
    snapshot.connectionState === "reconnecting" ||
    snapshot.connectionState === "offline";

  const filters: readonly { readonly id: FamilyRoomFilter; readonly label: string }[] = [
    { id: "all", label: gt({ context: "family room filter showing all rooms" })`All` },
    { id: "groups", label: gt({ context: "family room filter showing group rooms" })`Groups` },
    { id: "topics", label: gt({ context: "family room filter showing topic rooms" })`Topics` },
  ];

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex items-center justify-between gap-2 border-b border-border/80 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-sm font-semibold text-foreground">
            {title ?? copy.chatsTab}
          </h2>
          {showConnectionBadge ? (
            <Badge size="sm" variant="warning">
              {pavraFamilyChatConnectionLabel(snapshot.connectionState, m)}
            </Badge>
          ) : null}
        </div>
        <Menu>
          <MenuTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="outline"
                disabled={!canCreate}
                aria-label={gt`Start new family chat`}
                title={gt`Start new family chat`}
              />
            }
          >
            <PlusIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={onStartNewDm}>
              <MessageSquarePlusIcon aria-hidden />
              <MenuItemLabel>
                <T>New direct message</T>
              </MenuItemLabel>
            </MenuItem>
            <MenuItem onClick={onStartNewGroup}>
              <UsersIcon aria-hidden />
              <MenuItemLabel>
                <T>New group</T>
              </MenuItemLabel>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>

      <div
        role="tablist"
        aria-label={gt`Filter family chats`}
        className="flex items-center gap-1 border-b border-border/60 px-3 py-2"
      >
        {filters.map((item) => {
          const active = filter === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setFilter(item.id)}
              className={cn(
                "inline-flex h-7 cursor-pointer items-center rounded-full px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                active
                  ? "bg-primary text-primary-foreground"
                  : "bg-muted/60 text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              {item.label}
            </button>
          );
        })}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {visibleRooms.length === 0 ? (
          <div className="grid gap-2 px-3 py-8 text-center text-xs text-muted-foreground">
            <p>
              {filter === "groups" ? (
                <T>No group chats yet.</T>
              ) : filter === "topics" ? (
                <T>No topic chats yet.</T>
              ) : (
                <T>No conversations yet. Start a direct message or group chat.</T>
              )}
            </p>
          </div>
        ) : (
          <ul className="grid gap-0.5" role="list">
            {visibleRooms.map((room) => {
              const displayTitle = resolveFamilyRoomDisplayTitle(
                room,
                snapshot.selfActorId,
                snapshot.directoryById,
              );
              const selected = room.id === selectedRoomId;
              const outbox = snapshot.outboxByRoomId[room.id] ?? [];
              const hasFailedOutbox = outbox.some((entry) => entry.status === "failed");
              const previewText =
                room.lastMessagePreview ??
                (room.kind === "direct-pavra" ? gt`Ask Pavra a question` : gt`No messages yet`);
              const timestamp = formatDayAwareTimestamp(room.lastActivityAt, timestampFormat);

              return (
                <li key={room.id}>
                  <button
                    type="button"
                    aria-current={selected ? "page" : undefined}
                    onClick={() => onSelectRoom(room.id)}
                    className={cn(
                      "flex min-h-15 w-full cursor-pointer items-center gap-3 rounded-xl px-2.5 py-2 text-start transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      selected ? "bg-accent text-accent-foreground" : "hover:bg-accent/50",
                    )}
                  >
                    <RoomAvatar room={room} snapshot={snapshot} />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex min-w-0 items-center justify-between gap-2">
                        <span
                          className="truncate text-sm font-medium text-foreground"
                          dir={textDirection(displayTitle)}
                        >
                          {displayTitle}
                        </span>
                        <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                          {timestamp}
                        </span>
                      </div>
                      <div className="flex min-w-0 items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          {room.kind === "topic" ? (
                            <Badge size="sm" variant="secondary">
                              {pavraFamilyChatRoomKindLabel("topic", m)}
                            </Badge>
                          ) : null}
                          {(room.kind === "group" || room.kind === "topic") &&
                          room.assistantEnabled ? (
                            <BotIcon
                              aria-label={gt`Pavra enabled`}
                              className="size-3 shrink-0 text-info-foreground"
                            />
                          ) : null}
                          {(room.kind === "group" || room.kind === "topic") &&
                          (room.workers?.length ?? 0) > 0 ? (
                            <CpuIcon
                              aria-label={copy.namedWorkers}
                              className="size-3 shrink-0 text-info-foreground"
                            />
                          ) : null}
                          <span
                            className="truncate text-xs text-muted-foreground"
                            dir={textDirection(previewText)}
                          >
                            {previewText}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {hasFailedOutbox ? (
                            <AlertCircleIcon
                              aria-label={gt`Failed to send message`}
                              className="size-3.5 text-destructive"
                            />
                          ) : null}
                          {room.unreadCount > 0 ? (
                            <Badge size="sm" variant="default">
                              {room.unreadCount > 99 ? "99+" : room.unreadCount}
                            </Badge>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
