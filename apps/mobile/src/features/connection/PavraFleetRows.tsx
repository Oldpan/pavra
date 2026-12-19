import type { PavraFleetSync } from "@t3tools/client-runtime/connection";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import {
  useConnectPavraFleetMember,
  usePavraFleetMembers,
  usePavraFleetRefreshing,
  useRefreshPavraFleet,
} from "../../state/pavraFleet";

function statusToneClasses(status: PavraFleetSync.PavraFleetMemberStatus): {
  readonly container: string;
  readonly text: string;
} {
  switch (status) {
    case "error":
      return {
        container: "bg-danger/15",
        text: "text-danger-foreground",
      };
    case "pairing":
      return {
        container: "bg-primary/15",
        text: "text-primary-text",
      };
    case "offline":
    case "disabled":
    case "unsupported":
    case "dismissed":
    case "paired":
    case "local":
      return {
        container: "bg-subtle-strong",
        text: "text-foreground-muted",
      };
  }
}

export function PavraFleetRows() {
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
    <View collapsable={false} className="mt-5 gap-3">
      <View className="flex-row items-center justify-between px-1">
        <Text className="text-sm font-t3-bold uppercase text-foreground-muted">
          {gt`Synced from coordinator`}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Sync`}
          accessibilityState={{ busy: isRefreshing, disabled: isRefreshing }}
          disabled={isRefreshing}
          onPress={() => void refreshFleet(undefined)}
          className="flex-row items-center gap-1.5 px-2 py-1 active:opacity-70"
        >
          {isRefreshing ? <AppActivityIndicator colorClassName="accent-foreground-muted" /> : null}
          <Text className="text-xs font-t3-medium text-primary-text">
            {isRefreshing ? gt`Syncing…` : gt`Sync`}
          </Text>
        </Pressable>
      </View>

      <View collapsable={false} className="overflow-hidden rounded-[24px] bg-grouped-card">
        {members.map((member, index) => {
          const isPairing = member.status === "pairing";
          const isDisabled = member.status === "disabled";
          const tone = statusToneClasses(member.status);
          const actionLabel = isPairing
            ? gt`Pairing…`
            : member.status === "dismissed"
              ? gt`Connect`
              : gt`Retry`;
          return (
            <View
              key={`${member.coordinatorEnvironmentId}:${member.machineId}`}
              collapsable={false}
              className={cn(
                "flex-row items-center gap-3 px-4 py-3.5",
                index > 0 && "border-t border-border/50",
              )}
            >
              <View className="min-w-0 flex-1 gap-1">
                <View className="min-w-0 flex-row flex-wrap items-center gap-2">
                  <Text
                    className="min-w-0 flex-shrink text-base font-t3-bold leading-snug text-foreground"
                    numberOfLines={1}
                  >
                    {member.name}
                  </Text>
                  <View className={cn("rounded-full px-2 py-0.5", tone.container)}>
                    <Text className={cn("text-xs font-t3-medium", tone.text)}>
                      {statusLabel(member.status)}
                    </Text>
                  </View>
                </View>
                <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                  {gt`Via ${{ coordinator: member.coordinatorLabel }}`}
                </Text>
              </View>

              {isDisabled ? null : (
                <Button
                  label={actionLabel}
                  tone="secondary"
                  size="compact"
                  loading={isPairing}
                  disabled={isPairing}
                  onPress={() =>
                    void connectMember({
                      coordinatorEnvironmentId: member.coordinatorEnvironmentId,
                      machineId: member.machineId,
                    })
                  }
                />
              )}
            </View>
          );
        })}
      </View>
    </View>
  );
}
