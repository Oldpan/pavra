import { pavraFamilyChatConnectionLabel } from "@t3tools/shared/pavra/familyChatCopy";
import { useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { Notice } from "../../components/ui/Notice";
import {
  dismissMobileFamilyRevokedNotice,
  useFamilyPresence,
  useFamilyRevokedNotice,
} from "./familySessionStore";

export function FamilyHomeEntry(props: {
  readonly children: ReactNode;
  readonly onOpenFamily: () => void;
  readonly onAddConnection: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const presence = useFamilyPresence();
  const revokedNotice = useFamilyRevokedNotice();

  if (presence === "saved") {
    return (
      <>
        <EmptyState
          variant="plain"
          title={gt`Family profile`}
          detail={gt`Manage your profile and the devices signed in to your family.`}
          actionLabel={gt`Open family profile`}
          onAction={props.onOpenFamily}
        />
        <View className="flex-row justify-center">
          <Button
            tone="secondary"
            icon="plus"
            label={gt`Add environment`}
            onPress={props.onAddConnection}
          />
        </View>
      </>
    );
  }

  return (
    <>
      {revokedNotice ? (
        <View className="mb-4">
          <Notice
            tone="danger"
            icon="exclamationmark.triangle"
            message={pavraFamilyChatConnectionLabel("revoked", m)}
            onDismiss={dismissMobileFamilyRevokedNotice}
          />
        </View>
      ) : null}
      {props.children}
      <View className="gap-1.5">
        <View className="flex-row justify-center">
          <Button
            tone="secondary"
            icon="person.2"
            label={gt`Join a family`}
            onPress={props.onOpenFamily}
          />
        </View>
        <Text textRole="caption" className="text-center text-foreground-muted">
          {gt`Family access works without pairing a computer.`}
        </Text>
      </View>
    </>
  );
}
