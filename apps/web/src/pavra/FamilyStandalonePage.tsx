import type { PavraFamilyRoomId } from "@t3tools/contracts/pavraFamilyChat";
import { pavraFamilyChatCopy } from "@t3tools/shared/pavra/familyChatCopy";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  LaptopIcon,
  ListChecksIcon,
  MessageCircleIcon,
  PlusIcon,
  UserIcon,
} from "lucide-react";
import { useState } from "react";

import { PavraMark } from "~/components/PavraMark";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { useFamilyChatSnapshot, useMemberFamilyChatController } from "./familyChatClient";
import { FamilyChatShell } from "./FamilyChatShell";
import { FamilyMemberSessionBody, useFamilyMemberSession } from "./FamilyMemberView";
import { FAMILY_ADD_ENVIRONMENT_PARAM } from "./familyRoutes";
import { FamilyAvatarBadge } from "./FamilySharedUi";
import { FamilyTasksPlaceholder } from "./FamilyTasksPlaceholder";

type MemberShellTab = "chats" | "tasks" | "me";

function MemberConnectedEnvironmentsCard() {
  return (
    <section className="grid gap-3 rounded-xl border border-border/80 bg-card/40 p-4">
      <div className="space-y-1">
        <h3 className="text-sm font-medium text-foreground">
          <T>Connected environments</T>
        </h3>
        <p className="text-xs leading-relaxed text-muted-foreground">
          <T>
            Family mode works on its own without pairing a coding environment. You can also connect
            a computer separately if you use coding workspaces.
          </T>
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          render={<Link to="/pair" search={{ [FAMILY_ADD_ENVIRONMENT_PARAM]: 1 } as never} />}
        >
          <PlusIcon aria-hidden />
          <T>Add environment</T>
        </Button>
        <Button size="sm" variant="ghost" render={<Link to="/settings/connections" />}>
          <LaptopIcon aria-hidden />
          <T>Open Connections</T>
        </Button>
      </div>
    </section>
  );
}

export function FamilyStandalonePage() {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const session = useFamilyMemberSession();
  const [tab, setTab] = useState<MemberShellTab>("chats");
  const [selectedRoomId, setSelectedRoomId] = useState<PavraFamilyRoomId | null>(null);

  const isActive = session.view.kind === "active";
  const activeOrigin = session.view.kind === "active" ? session.view.origin : null;
  const activeDeviceId = session.view.kind === "active" ? session.view.session.deviceId : null;

  const chatController = useMemberFamilyChatController({
    origin: activeOrigin,
    deviceId: activeDeviceId,
    active: isActive,
    onRevoked: () => {
      setSelectedRoomId(null);
      setTab("chats");
      session.markRevoked();
    },
  });
  const chatSnapshot = useFamilyChatSnapshot(chatController);

  if (session.view.kind !== "active") {
    return (
      <div className="flex h-dvh min-h-0 flex-col bg-background text-foreground">
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <main className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both px-4 py-6 sm:px-6 sm:py-10">
          <div className="mx-auto grid w-full max-w-xl gap-6">
            <header className="flex min-w-0 flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <PavraMark aria-hidden className="size-5 shrink-0" />
                <div className="min-w-0">
                  <h1 className="truncate text-lg font-semibold tracking-tight text-foreground">
                    {gt`${{ app: PAVRA.name }} Family`}
                  </h1>
                  <p className="text-xs text-muted-foreground">
                    <T>Family identity and device access</T>
                  </p>
                </div>
              </div>
              <Button size="xs" variant="ghost" render={<Link to="/" />}>
                <ArrowLeftIcon aria-hidden />
                <T context="verb, returns to the previous app screen">Back</T>
              </Button>
            </header>

            <FamilyMemberSessionBody controller={session} />
          </div>
        </main>
      </div>
    );
  }

  const { member } = session.view.session;
  const effectiveRoomId =
    selectedRoomId !== null && chatSnapshot.roomsById[selectedRoomId] !== undefined
      ? selectedRoomId
      : null;

  const handleAskPavra = () => {
    const directPavraId =
      chatSnapshot.roomIds.find((id) => chatSnapshot.roomsById[id]?.kind === "direct-pavra") ??
      null;
    if (directPavraId !== null) {
      setSelectedRoomId(directPavraId);
    }
    setTab("chats");
  };

  const navTabs = [
    {
      id: "chats" as const,
      label: copy.chatsTab,
      Icon: MessageCircleIcon,
      unread: chatSnapshot.totalUnreadCount,
    },
    {
      id: "tasks" as const,
      label: copy.tasksTab,
      Icon: ListChecksIcon,
      unread: 0,
    },
    {
      id: "me" as const,
      label: copy.meTab,
      Icon: UserIcon,
      unread: 0,
    },
  ];

  const hideMobileBottomNav = tab === "chats" && effectiveRoomId !== null;

  return (
    <div
      className="flex h-dvh min-h-0 flex-col overflow-hidden bg-background text-foreground"
      data-family-member-shell="true"
    >
      {isElectron ? <WorkspacePageHeader electron /> : null}

      <header className="hidden h-12 shrink-0 items-center justify-between gap-4 border-b border-border/80 bg-background px-4 md:flex">
        <div className="flex min-w-0 items-center gap-2">
          <PavraMark aria-hidden className="size-5 shrink-0" />
          <span className="truncate text-sm font-semibold tracking-tight text-foreground">
            {gt`${{ app: PAVRA.name }} Family`}
          </span>
        </div>

        <nav
          role="tablist"
          aria-label={gt`Family sections`}
          className="flex items-center gap-1 rounded-full border border-border/80 bg-muted/40 p-1"
        >
          {navTabs.map((item) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(item.id)}
                className={cn(
                  "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  active
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <item.Icon aria-hidden className="size-3.5" />
                <span>{item.label}</span>
                {item.unread > 0 ? (
                  <Badge size="sm" variant="default">
                    {item.unread > 99 ? "99+" : item.unread}
                  </Badge>
                ) : null}
              </button>
            );
          })}
        </nav>

        <div className="flex min-w-0 items-center gap-2">
          <FamilyAvatarBadge avatar={member.avatar} size="sm" />
          <span
            className="max-w-36 truncate text-xs font-medium text-foreground"
            dir={textDirection(member.name)}
          >
            {member.name}
          </span>
        </div>
      </header>

      {tab !== "chats" ? (
        <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/80 bg-background px-4 md:hidden">
          <div className="flex min-w-0 items-center gap-2">
            <PavraMark aria-hidden className="size-4 shrink-0" />
            <h1 className="truncate text-sm font-semibold text-foreground">
              {tab === "tasks" ? copy.tasksTab : copy.meTab}
            </h1>
          </div>
        </header>
      ) : null}

      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {tab === "chats" ? (
          <FamilyChatShell
            role="member"
            controller={chatController}
            snapshot={chatSnapshot}
            selectedRoomId={effectiveRoomId}
            onSelectRoom={setSelectedRoomId}
            listTitle={copy.chatsTab}
          />
        ) : tab === "tasks" ? (
          <FamilyTasksPlaceholder
            chatSupported={chatSnapshot.chatSupported}
            onAskPavra={handleAskPavra}
          />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both px-4 py-5 sm:px-6 sm:py-8">
            <div className="mx-auto w-full max-w-2xl">
              <FamilyMemberSessionBody
                controller={session}
                footer={<MemberConnectedEnvironmentsCard />}
              />
            </div>
          </div>
        )}
      </main>

      {!hideMobileBottomNav ? (
        <nav
          role="tablist"
          aria-label={gt`Family sections`}
          className="flex shrink-0 items-center border-t border-border/80 bg-background px-2 pt-1.5 pb-2 md:hidden"
        >
          {navTabs.map((item) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(item.id)}
                className={cn(
                  "flex min-h-13 flex-1 cursor-pointer flex-col items-center justify-center gap-1 rounded-xl px-2 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  active ? "text-primary" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span
                  className={cn(
                    "relative inline-flex h-7 w-14 items-center justify-center rounded-full transition-colors",
                    active && "bg-primary/12",
                  )}
                >
                  <item.Icon aria-hidden className="size-4.5" />
                  {item.unread > 0 ? (
                    <span className="absolute -end-0.5 -top-0.5 inline-flex min-h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-2xs font-semibold text-primary-foreground tabular-nums">
                      {item.unread > 99 ? "99+" : item.unread}
                    </span>
                  ) : null}
                </span>
                <span className="truncate leading-none">{item.label}</span>
              </button>
            );
          })}
        </nav>
      ) : null}
    </div>
  );
}
