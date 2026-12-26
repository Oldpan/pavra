import type {
  FamilyChatController,
  FamilyChatResolvedRoom,
  FamilyChatSnapshot,
} from "@t3tools/client-runtime/pavra/familyChatStore";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PavraFamilyRoomId } from "@t3tools/contracts/pavraFamilyChat";
import {
  pavraFamilyChatConnectionLabel,
  pavraFamilyChatCopy,
  pavraFamilyChatErrorMessage,
  pavraFamilyChatRoomKindLabel,
} from "@t3tools/shared/pavra/familyChatCopy";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { EmptyState } from "../../components/ui/EmptyState";
import { Notice } from "../../components/ui/Notice";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useDeadlinePassed } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { useSuppressAndroidHomeFab } from "../home/FabScrollContext";
import { AssistantAvatar } from "./AssistantAvatar";
import { formatFamilyTimestamp } from "./family.logic";
import {
  filterFamilyRooms,
  resolveRoomAvatar,
  resolveRoomDisplayTitle,
  type FamilyChatsFilter,
} from "./familyChat.logic";
import { useFamilyChatSession } from "./familyChatRuntime";
import { FamilyCreateRoomSheet, type FamilyCreateRoomSheetMode } from "./FamilyCreateRoomSheet";
import { useFamilyRevokedNotice } from "./familySessionStore";

const REFRESH_INDICATOR_MS = 350;

export function FamilyChatsView(props: {
  readonly role: "member" | "owner";
  readonly title: string;
  readonly controller: FamilyChatController | null;
  readonly snapshot: FamilyChatSnapshot | null;
  readonly bottomClearance: number;
  readonly onOpenRoom: (roomId: PavraFamilyRoomId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const locale = useFormattingLocale();
  const [filter, setFilter] = useState<FamilyChatsFilter>("all");
  const [createMode, setCreateMode] = useState<FamilyCreateRoomSheetMode | null>(null);
  const [refreshUntilMs, setRefreshUntilMs] = useState<number | null>(null);

  const refreshDone = useDeadlinePassed(refreshUntilMs);
  const pullRefreshing = refreshUntilMs !== null && !refreshDone;

  const revokedNotice = useFamilyRevokedNotice();
  const snapshot = props.snapshot;
  const connectionState = snapshot?.connectionState ?? "connecting";
  const chatSupported = snapshot?.chatSupported ?? true;
  const isRevoked = connectionState === "revoked" || (props.role === "member" && revokedNotice);
  const isUnsupported = !chatSupported || connectionState === "unsupported";
  const isOfflineOrReconnecting =
    connectionState === "offline" ||
    connectionState === "reconnecting" ||
    connectionState === "connecting";

  const rooms: FamilyChatResolvedRoom[] = snapshot
    ? snapshot.roomIds
        .map((id) => snapshot.roomsById[id])
        .filter((room): room is FamilyChatResolvedRoom => room !== undefined)
    : [];
  const filteredRooms = filterFamilyRooms(rooms, filter);

  const canCreate =
    props.controller !== null && !isUnsupported && !isRevoked && snapshot?.synced === true;

  const handleRefresh = () => {
    if (props.controller === null || isRevoked) return;
    setRefreshUntilMs(Date.now() + REFRESH_INDICATOR_MS);
    if (connectionState === "connected") {
      void props.controller.sync();
    } else {
      props.controller.reconnect();
    }
  };

  const menus: readonly AppBarMenu[] = canCreate
    ? [
        {
          title: gt`New chat`,
          icon: "plus",
          items: [
            {
              id: "family-chat-new-dm",
              title: gt`New direct message`,
              icon: "bubble.left",
              onPress: () => setCreateMode({ kind: "dm" }),
            },
            {
              id: "family-chat-new-group",
              title: gt({ context: "create a new family chat group" })`New group`,
              icon: "person.2",
              onPress: () => setCreateMode({ kind: "group" }),
            },
          ],
        },
      ]
    : [];

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={props.title}
        subtitle={
          isOfflineOrReconnecting ? pavraFamilyChatConnectionLabel(connectionState, m) : null
        }
        menus={menus}
        refresh={
          !isRevoked && props.controller !== null
            ? {
                accessibilityLabel: gt`Refresh family chats`,
                onPress: handleRefresh,
              }
            : undefined
        }
      />

      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-4 pt-3"
        contentContainerStyle={{ paddingBottom: props.bottomClearance + 24 }}
        refreshControl={<RefreshControl refreshing={pullRefreshing} onRefresh={handleRefresh} />}
      >
        {isOfflineOrReconnecting && !isUnsupported && !isRevoked ? (
          <View className="flex-row items-center justify-between gap-2 rounded-2xl border border-border bg-card px-3.5 py-2.5">
            <View className="min-w-0 flex-1 flex-row items-center gap-2">
              <SymbolView
                name={connectionState === "offline" ? "wifi.slash" : "arrow.triangle.2.circlepath"}
                size={15}
                tintColorClassName="accent-icon-muted"
              />
              <Text textRole="footnote" className="shrink text-foreground-muted" numberOfLines={1}>
                {pavraFamilyChatConnectionLabel(connectionState, m)}
              </Text>
            </View>
            {connectionState === "offline" && props.controller !== null ? (
              <Button size="compact" tone="secondary" label={copy.retry} onPress={handleRefresh} />
            ) : null}
          </View>
        ) : null}

        {isRevoked ? (
          <Notice
            tone="danger"
            icon="exclamationmark.triangle"
            message={pavraFamilyChatConnectionLabel("revoked", m)}
          />
        ) : isUnsupported ? (
          <View className="gap-3">
            <Notice icon="info.circle" message={pavraFamilyChatConnectionLabel("unsupported", m)} />
            {props.role === "member" ? (
              <Text textRole="footnote" className="px-1 text-foreground-muted">
                <T>
                  Your family profile and device management in Me continue to work with this
                  coordinator.
                </T>
              </Text>
            ) : null}
          </View>
        ) : (
          <>
            {snapshot?.syncErrorCode ? (
              <Notice
                tone="danger"
                icon="exclamationmark.triangle"
                message={pavraFamilyChatErrorMessage(snapshot.syncErrorCode, m)}
              />
            ) : null}

            <View className="flex-row flex-wrap gap-2">
              <Chip
                label={gt({ context: "filter showing all family chats" })`All`}
                selected={filter === "all"}
                onPress={() => setFilter("all")}
              />
              <Chip
                label={gt({ context: "filter showing group chats" })`Groups`}
                selected={filter === "groups"}
                onPress={() => setFilter("groups")}
              />
              <Chip
                label={gt({ context: "filter showing topic chats" })`Topics`}
                selected={filter === "topics"}
                onPress={() => setFilter("topics")}
              />
            </View>

            {snapshot === null || (!snapshot.synced && snapshot.syncing && rooms.length === 0) ? (
              <View className="items-center gap-3 py-12">
                <AppActivityIndicator />
                <Text textRole="footnote" className="text-foreground-muted">
                  <T>Loading family chats…</T>
                </Text>
              </View>
            ) : filteredRooms.length === 0 ? (
              <EmptyState
                variant="plain"
                title={
                  filter === "groups"
                    ? gt`No groups yet`
                    : filter === "topics"
                      ? gt`No topics yet`
                      : gt`No family chats yet`
                }
                detail={
                  filter === "groups"
                    ? gt`Create a group to talk with several family members together.`
                    : filter === "topics"
                      ? gt`Topics branch off from a conversation or a shared excerpt.`
                      : gt`Start a direct message or group with your family.`
                }
                actionLabel={
                  canCreate && filter !== "topics"
                    ? filter === "groups"
                      ? gt({ context: "create a new family chat group" })`New group`
                      : gt`New direct message`
                    : undefined
                }
                onAction={
                  canCreate && filter !== "topics"
                    ? () => setCreateMode({ kind: filter === "groups" ? "group" : "dm" })
                    : undefined
                }
              />
            ) : (
              <View className="overflow-hidden rounded-2xl border border-border bg-grouped-card">
                {filteredRooms.map((room, index) => {
                  const displayTitle = resolveRoomDisplayTitle(
                    room,
                    snapshot.directoryById,
                    snapshot.selfActorId,
                  );
                  const avatar = resolveRoomAvatar(
                    room,
                    snapshot.directoryById,
                    snapshot.selfActorId,
                  );
                  const unread = room.unreadCount;
                  const kindBadge =
                    room.kind === "group" || room.kind === "topic"
                      ? pavraFamilyChatRoomKindLabel(room.kind, m)
                      : null;

                  return (
                    <Pressable
                      key={room.id}
                      accessibilityRole="button"
                      accessibilityLabel={displayTitle}
                      onPress={() => props.onOpenRoom(room.id)}
                      className={cn(
                        "min-h-[64px] flex-row items-center gap-3 px-3.5 py-3 active:opacity-70",
                        index > 0 && "border-t border-border-subtle",
                      )}
                    >
                      <View className="size-10 items-center justify-center rounded-full bg-subtle">
                        {avatar.kind === "pavra" ? (
                          <AssistantAvatar size={36} />
                        ) : avatar.kind === "actor" && avatar.avatar ? (
                          <Text style={{ fontSize: 20 }}>{avatar.avatar}</Text>
                        ) : avatar.kind === "group" ? (
                          <SymbolView name="person.2" size={19} tintColorClassName="accent-icon" />
                        ) : avatar.kind === "topic" ? (
                          <SymbolView
                            name="quote.bubble"
                            size={19}
                            tintColorClassName="accent-icon"
                          />
                        ) : (
                          <SymbolView
                            name="person.crop.circle"
                            size={22}
                            tintColorClassName="accent-icon"
                          />
                        )}
                      </View>

                      <View className="min-w-0 flex-1 gap-1">
                        <View className="flex-row items-center justify-between gap-2">
                          <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
                            <Text
                              textRole="body"
                              className="shrink font-t3-semibold text-foreground"
                              numberOfLines={1}
                            >
                              {displayTitle}
                            </Text>
                            {room.kind === "direct-pavra" ? (
                              <SymbolView
                                name="pin"
                                size={12}
                                tintColorClassName="accent-icon-muted"
                              />
                            ) : kindBadge ? (
                              <View className="rounded-full bg-subtle px-2 py-0.5">
                                <Text textRole="caption" className="text-foreground-muted">
                                  {kindBadge}
                                </Text>
                              </View>
                            ) : null}
                          </View>
                          <Text
                            textRole="caption"
                            className="shrink-0 text-foreground-muted"
                            numberOfLines={1}
                          >
                            {formatFamilyTimestamp(room.lastActivityAt, locale)}
                          </Text>
                        </View>

                        <View className="flex-row items-center justify-between gap-2">
                          <Text
                            textRole="footnote"
                            className="min-w-0 flex-1 text-foreground-muted"
                            numberOfLines={1}
                          >
                            {room.readOnly
                              ? copy.readOnlyDm
                              : (room.lastMessagePreview ?? gt`No messages yet`)}
                          </Text>
                          {unread > 0 ? (
                            <View className="min-h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1.5">
                              <Text
                                textRole="caption"
                                className="font-t3-semibold text-primary-foreground"
                                maxFontSizeMultiplier={1.2}
                              >
                                {unread > 99 ? "99+" : unread}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            )}
          </>
        )}
      </ScreenScrollView>

      {createMode !== null && props.controller !== null && snapshot !== null ? (
        <FamilyCreateRoomSheet
          mode={createMode}
          role={props.role}
          workersSupported={snapshot.workersSupported}
          controller={props.controller}
          selfActorId={snapshot.selfActorId}
          directory={snapshot.directory}
          onCreated={(room) => {
            setCreateMode(null);
            props.onOpenRoom(room.id);
          }}
          onClose={() => setCreateMode(null)}
        />
      ) : null}
    </View>
  );
}

export type FamilyChatsRouteProps = StaticScreenProps<{
  readonly role?: "member" | "owner";
  readonly environmentId?: EnvironmentId;
}>;

export function FamilyChatsRouteScreen({ route }: FamilyChatsRouteProps) {
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const focused = useIsFocused();
  useSuppressAndroidHomeFab(focused);

  const role = route.params?.role ?? "owner";
  const environmentId = route.params?.environmentId ?? null;
  const session = useFamilyChatSession({ role, environmentId });

  return (
    <FamilyChatsView
      role={role}
      title={copy.familyChats}
      controller={session.controller}
      snapshot={session.snapshot}
      bottomClearance={Math.max(16, insets.bottom)}
      onOpenRoom={(roomId) => {
        navigation.dispatch(
          StackActions.push("FamilyRoom", {
            roomId,
            role,
            ...(session.coordinator
              ? { environmentId: session.coordinator.environmentId }
              : environmentId !== null
                ? { environmentId }
                : {}),
          }),
        );
      }}
    />
  );
}
