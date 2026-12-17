import { useGT } from "gt-react-native";
import { useEffect } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListRow } from "../../components/ui/ListRow";
import { hydrateMobileFamilyPresence, useFamilyPresence } from "./familySessionStore";

export function FamilyHomeEntry(props: { readonly onOpenFamily: () => void }) {
  const gt = useGT();
  const presence = useFamilyPresence();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Check saved origin+deviceId once so an unpaired family member can reopen their profile from Home.
  useEffect(() => {
    void hydrateMobileFamilyPresence();
  }, []);

  if (presence === "saved") {
    return (
      <View className="mt-5 w-full overflow-hidden rounded-2xl border border-border bg-grouped-card">
        <ListRow
          icon="person.2"
          label={gt`Family profile`}
          description={gt`Reopen your family profile`}
          onPress={props.onOpenFamily}
        />
      </View>
    );
  }

  return (
    <View className="mt-4 items-center gap-1.5">
      <Button
        tone="secondary"
        icon="person.2"
        label={gt`Join a family`}
        onPress={props.onOpenFamily}
      />
      <Text textRole="caption" className="text-center text-foreground-muted">
        {gt`Family access works without pairing a computer.`}
      </Text>
    </View>
  );
}
