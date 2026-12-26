import type {
  FamilyCoordinatorHost,
  FamilyCoordinatorSelectionSnapshot,
  FamilyCoordinatorUnavailableReason,
  ResolvedFamilyCoordinators,
} from "@t3tools/client-runtime/pavra/familyHosts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PavraFamilyRoomId } from "@t3tools/contracts/pavraFamilyChat";
import {
  pavraFamilyChatConnectionLabel,
  pavraFamilyChatCopy,
} from "@t3tools/shared/pavra/familyChatCopy";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { MessagesSquareIcon, SettingsIcon, ShieldAlertIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { SidebarInset } from "~/components/ui/sidebar";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { textDirection } from "~/textDirection";
import {
  useFamilyChatSnapshot,
  useFamilyCoordinatorHosts,
  useOwnerFamilyChatController,
} from "./familyChatClient";
import { FamilyChatShell } from "./FamilyChatShell";

function OwnerChatChooseCoordinator({
  coordinators,
  onSelect,
}: {
  readonly coordinators: readonly FamilyCoordinatorHost[];
  readonly onSelect: (environmentId: EnvironmentId) => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <div className="grid w-full max-w-md gap-3 rounded-xl border border-border/80 bg-card/40 p-5">
        <h2 className="text-sm font-semibold text-foreground">
          <T>Choose a family coordinator</T>
        </h2>
        <p className="text-xs leading-relaxed text-muted-foreground">
          <T>Select which connected coordinator host to open family chats on.</T>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {coordinators.map((target) => (
            <Button
              key={target.environmentId}
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onSelect(target.environmentId)}
            >
              <span className="max-w-64 truncate" dir={textDirection(target.displayName)}>
                {target.displayName}
              </span>
            </Button>
          ))}
        </div>
      </div>
    </div>
  );
}

function OwnerChatSelectedUnavailable({
  reason,
  selected,
  alternatives,
  onSelectAlternative,
}: {
  readonly reason: FamilyCoordinatorUnavailableReason;
  readonly selected: FamilyCoordinatorSelectionSnapshot;
  readonly alternatives: readonly FamilyCoordinatorHost[];
  readonly onSelectAlternative: (environmentId: EnvironmentId) => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <div className="grid w-full max-w-md gap-3">
        {reason === "denied" ? (
          <Alert variant="warning">
            <ShieldAlertIcon aria-hidden />
            <AlertDescription>
              <T>
                This connection does not have family chat permissions on{" "}
                <Var>{selected.displayName}</Var>.
              </T>
            </AlertDescription>
          </Alert>
        ) : reason === "unsupported" ? (
          <Alert variant="info">
            <AlertDescription>
              <T>
                Update <Var>{selected.displayName}</Var> to enable family chats.
              </T>
            </AlertDescription>
          </Alert>
        ) : reason === "removed" ? (
          <Alert variant="warning">
            <ShieldAlertIcon aria-hidden />
            <AlertDescription>
              <T>
                <Var>{selected.displayName}</Var> is no longer available.
              </T>
            </AlertDescription>
          </Alert>
        ) : (
          <Alert variant="info">
            <AlertDescription>
              <T>
                Reconnect <Var>{selected.displayName}</Var> to continue family chats.
              </T>
            </AlertDescription>
          </Alert>
        )}

        {alternatives.length > 0 ? (
          <div className="grid gap-2.5 rounded-xl border border-border/80 bg-card/40 p-3.5">
            <p className="text-xs leading-relaxed text-muted-foreground">
              <T>Stay on this host to resume automatically, or choose another coordinator host.</T>
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {alternatives.map((target) => (
                <Button
                  key={target.environmentId}
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => onSelectAlternative(target.environmentId)}
                >
                  <span className="max-w-64 truncate" dir={textDirection(target.displayName)}>
                    {target.displayName}
                  </span>
                </Button>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function OwnerChatNoneEligible({
  coordinators,
}: {
  readonly coordinators: ResolvedFamilyCoordinators;
}) {
  const firstDenied = coordinators.denied[0];
  const firstUnsupported = coordinators.unsupported[0];
  const firstOffline = coordinators.offline[0];
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <div className="w-full max-w-md">
        {firstDenied ? (
          <Alert variant="warning">
            <ShieldAlertIcon aria-hidden />
            <AlertDescription>
              <T>
                This connection does not have family chat permissions on{" "}
                <Var>{firstDenied.displayName}</Var>.
              </T>
            </AlertDescription>
          </Alert>
        ) : firstUnsupported ? (
          <Alert variant="info">
            <AlertDescription>
              <T>
                Update <Var>{firstUnsupported.displayName}</Var> to enable family chats.
              </T>
            </AlertDescription>
          </Alert>
        ) : firstOffline ? (
          <Alert variant="info">
            <AlertDescription>
              <T>
                Reconnect <Var>{firstOffline.displayName}</Var> to view family chats.
              </T>
            </AlertDescription>
          </Alert>
        ) : (
          <Alert variant="info">
            <AlertTitle>
              <T>No family coordinator connected</T>
            </AlertTitle>
            <AlertDescription>
              <T>Connect to a coordinator host with family chat enabled to start messaging.</T>
            </AlertDescription>
          </Alert>
        )}
      </div>
    </div>
  );
}

export function FamilyOwnerChatsPage({
  initialRoomId = null,
  initialEnvironmentId = null,
}: {
  readonly initialRoomId?: PavraFamilyRoomId | null;
  readonly initialEnvironmentId?: EnvironmentId | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);
  const { coordinators, selectionView, selectCoordinator } = useFamilyCoordinatorHosts();
  const [selectedRoomId, setSelectedRoomId] = useState<PavraFamilyRoomId | null>(initialRoomId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- selects the coordinator named in URL search params when landing from Share to family topic
  useEffect(() => {
    if (
      initialEnvironmentId !== null &&
      coordinators.all.some((host) => host.environmentId === initialEnvironmentId)
    ) {
      selectCoordinator(initialEnvironmentId);
    }
  }, [coordinators.all, initialEnvironmentId, selectCoordinator]);

  const activeHost = selectionView.kind === "active" ? selectionView.coordinator : null;
  const controller = useOwnerFamilyChatController({
    environmentId: activeHost?.environmentId ?? null,
    hostId: activeHost?.hostId ?? null,
    chatSupported: activeHost?.chatSupported ?? false,
    workersSupported: activeHost?.workersSupported ?? false,
    enabled: activeHost !== null,
  });
  const snapshot = useFamilyChatSnapshot(controller);

  const effectiveRoomId =
    selectedRoomId !== null && snapshot.roomsById[selectedRoomId] !== undefined
      ? selectedRoomId
      : initialRoomId !== null && snapshot.roomsById[initialRoomId] !== undefined
        ? initialRoomId
        : null;

  return (
    <SidebarInset
      {...workspaceAreaProps("family-chats", 1, copy.familyChats)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border/80">
          <div className="flex min-w-0 items-center gap-2">
            <MessagesSquareIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <h1 className="truncate text-sm font-semibold text-foreground">{copy.familyChats}</h1>
          </div>
          <div className="min-w-0 flex-1" />
          <div className="flex items-center gap-2 [-webkit-app-region:no-drag]">
            {selectionView.kind === "active" && selectionView.eligible.length > 1 ? (
              <Select
                value={selectionView.coordinator.environmentId}
                onValueChange={(next) => {
                  if (next !== null) {
                    setSelectedRoomId(null);
                    selectCoordinator(next);
                  }
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Family coordinator host`}>
                  <SelectValue>
                    {(value: EnvironmentId) => {
                      const target = selectionView.eligible.find(
                        (item) => item.environmentId === value,
                      );
                      if (!target) return null;
                      return (
                        <span className="truncate" dir={textDirection(target.displayName)}>
                          {target.displayName}
                        </span>
                      );
                    }}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  {selectionView.eligible.map((target) => (
                    <SelectItem key={target.environmentId} value={target.environmentId}>
                      <span className="truncate" dir={textDirection(target.displayName)}>
                        {target.displayName}
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : activeHost !== null ? (
              <Badge size="sm" variant="secondary">
                <span className="max-w-44 truncate" dir={textDirection(activeHost.displayName)}>
                  {activeHost.displayName}
                </span>
              </Badge>
            ) : null}

            <Button size="xs" variant="outline" render={<Link to="/settings/family" />}>
              <SettingsIcon aria-hidden />
              <T>Family settings</T>
            </Button>
          </div>
        </WorkspacePageHeader>

        {selectionView.kind === "active" ? (
          selectionView.chatSupported ? (
            <FamilyChatShell
              key={selectionView.coordinator.environmentId}
              role="owner"
              controller={controller}
              snapshot={snapshot}
              selectedRoomId={effectiveRoomId}
              onSelectRoom={setSelectedRoomId}
              listTitle={copy.familyChats}
            />
          ) : (
            <div className="flex min-h-0 flex-1 items-center justify-center p-6">
              <div className="w-full max-w-md">
                <Alert variant="info">
                  <AlertTitle>
                    <T>Family chat requires an updated coordinator</T>
                  </AlertTitle>
                  <AlertDescription>
                    {pavraFamilyChatConnectionLabel("unsupported", m)}
                  </AlertDescription>
                </Alert>
              </div>
            </div>
          )
        ) : selectionView.kind === "choose" ? (
          <OwnerChatChooseCoordinator
            coordinators={selectionView.eligible}
            onSelect={selectCoordinator}
          />
        ) : selectionView.kind === "unavailable" ? (
          <OwnerChatSelectedUnavailable
            reason={selectionView.reason}
            selected={selectionView.selected}
            alternatives={selectionView.alternatives}
            onSelectAlternative={selectCoordinator}
          />
        ) : (
          <OwnerChatNoneEligible coordinators={selectionView.coordinators} />
        )}
      </div>
    </SidebarInset>
  );
}
