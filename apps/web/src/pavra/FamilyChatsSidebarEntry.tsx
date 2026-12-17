import { pavraFamilyChatCopy } from "@t3tools/shared/pavra/familyChatCopy";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { MessagesSquareIcon } from "lucide-react";

import { Badge } from "~/components/ui/badge";
import { SidebarMenuButton } from "~/components/ui/sidebar";
import {
  useFamilyChatSnapshot,
  useFamilyCoordinatorHosts,
  useOwnerFamilyChatController,
} from "./familyChatClient";
import { FAMILY_CHATS_PAGE_PATH } from "./familyRoutes";

export function FamilyChatsSidebarEntry() {
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const navigate = useNavigate();
  const location = useLocation();
  const { coordinators, selectionView } = useFamilyCoordinatorHosts();

  const activeChatHost =
    selectionView.kind === "active" && selectionView.chatSupported
      ? selectionView.coordinator
      : coordinators.chatEligible.length === 1
        ? (coordinators.chatEligible[0] ?? null)
        : null;

  const controller = useOwnerFamilyChatController({
    environmentId: activeChatHost?.environmentId ?? null,
    hostId: activeChatHost?.hostId ?? null,
    chatSupported: activeChatHost?.chatSupported ?? false,
    enabled: coordinators.hasAnyChatCoordinator && activeChatHost !== null,
  });
  const snapshot = useFamilyChatSnapshot(controller);

  if (!coordinators.hasAnyChatCoordinator) {
    return null;
  }

  const isActive =
    location.pathname === FAMILY_CHATS_PAGE_PATH ||
    location.pathname === `${FAMILY_CHATS_PAGE_PATH}/`;
  const unreadCount = snapshot.totalUnreadCount;

  return (
    <div className="mt-0.5">
      <SidebarMenuButton
        isActive={isActive}
        title={copy.familyChats}
        onClick={() => void navigate({ to: FAMILY_CHATS_PAGE_PATH })}
      >
        <MessagesSquareIcon aria-hidden />
        <span className="min-w-0 flex-1 truncate">{copy.familyChats}</span>
        {unreadCount > 0 ? (
          <Badge size="sm" variant="default">
            {unreadCount > 99 ? "99+" : unreadCount}
          </Badge>
        ) : null}
      </SidebarMenuButton>
    </div>
  );
}
