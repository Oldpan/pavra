import {
  pavraFamilyChatConnectionLabel,
  pavraFamilyChatCopy,
} from "@t3tools/shared/pavra/familyChatCopy";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { EmptyState } from "../../components/ui/EmptyState";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";

export function FamilyTasksTab(props: {
  readonly chatSupported: boolean;
  readonly busy?: boolean;
  readonly bottomClearance: number;
  readonly onAskPavra: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraFamilyChatCopy(m);

  return (
    <View className="flex-1 bg-screen">
      <AppBar title={copy.tasksTab} />
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="flex-grow justify-center gap-4 px-5 py-6"
        contentContainerStyle={{ paddingBottom: props.bottomClearance + 20 }}
      >
        {!props.chatSupported ? (
          <Notice icon="info.circle" message={pavraFamilyChatConnectionLabel("unsupported", m)} />
        ) : null}
        <EmptyState
          variant="plain"
          title={gt`Family tasks are coming soon`}
          detail={copy.tasksComingSoon}
          actionLabel={props.chatSupported ? copy.askPavra : undefined}
          onAction={props.chatSupported && !props.busy ? props.onAskPavra : undefined}
        />
      </ScreenScrollView>
    </View>
  );
}
