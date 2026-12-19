import type { PavraFleetSync } from "@t3tools/client-runtime/connection";
import { RefreshCwIcon } from "lucide-react";
import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import {
  useConnectPavraFleetMember,
  usePavraFleetMembers,
  usePavraFleetRefreshing,
  useRefreshPavraFleet,
} from "../../state/pavraFleet";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function statusToneClass(status: PavraFleetSync.PavraFleetMemberStatus): string {
  switch (status) {
    case "error":
      return "border-destructive/30 bg-destructive/10 text-destructive";
    case "pairing":
      return "border-primary/30 bg-primary/10 text-primary";
    case "offline":
    case "disabled":
    case "unsupported":
    case "dismissed":
    case "paired":
    case "local":
      return "border-border/80 bg-muted/40 text-muted-foreground";
  }
}

export function PavraFleetSection() {
  const gt = useGT();
  const members = usePavraFleetMembers();
  const isRefreshing = usePavraFleetRefreshing();
  const refreshFleet = useRefreshPavraFleet();
  const connectMember = useConnectPavraFleetMember();

  if (members.length === 0) {
    return null;
  }

  const statusLabel = (status: PavraFleetSync.PavraFleetMemberStatus): string => {
    switch (status) {
      case "pairing":
        return gt`Pairing…`;
      case "offline":
        return gt`Offline`;
      case "disabled":
        return gt`Pairing disabled`;
      case "unsupported":
        return gt`Update required`;
      case "dismissed":
        return gt`Removed`;
      case "error":
        return gt`Pairing failed`;
      case "paired":
        return gt`Connected`;
      case "local":
        return gt`This device`;
    }
  };

  return (
    <SettingsSection
      id="pavra-fleet"
      title={gt`Synced from coordinator`}
      headerAction={
        <Button
          size="xs"
          variant="ghost"
          disabled={isRefreshing}
          aria-busy={isRefreshing}
          onClick={() => void refreshFleet(undefined)}
        >
          <RefreshCwIcon className={cn("size-3.5", isRefreshing && "animate-spin")} />
          <span>{isRefreshing ? gt`Syncing…` : gt`Sync`}</span>
        </Button>
      }
    >
      {members.map((member) => {
        const isPairing = member.status === "pairing";
        const isDisabled = member.status === "disabled";
        const actionLabel = isPairing
          ? gt`Pairing…`
          : member.status === "dismissed"
            ? gt`Connect`
            : gt`Retry`;
        return (
          <SettingsRow
            key={`${member.coordinatorEnvironmentId}:${member.machineId}`}
            title={
              <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="truncate">{member.name}</span>
                <span
                  className={cn(
                    "inline-flex h-5 shrink-0 items-center rounded-md border px-1.5 text-3xs font-medium",
                    statusToneClass(member.status),
                  )}
                >
                  {statusLabel(member.status)}
                </span>
              </span>
            }
            description={gt`Via ${{ coordinator: member.coordinatorLabel }}`}
            control={
              isDisabled ? null : (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={isPairing}
                  onClick={() =>
                    void connectMember({
                      coordinatorEnvironmentId: member.coordinatorEnvironmentId,
                      machineId: member.machineId,
                    })
                  }
                >
                  {isPairing ? <Spinner size="xs" /> : null}
                  <span>{actionLabel}</span>
                </Button>
              )
            }
          />
        );
      })}
    </SettingsSection>
  );
}
