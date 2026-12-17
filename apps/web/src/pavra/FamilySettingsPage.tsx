import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";

import { SettingsPageContainer, SettingsSection } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { FamilyMemberView } from "./FamilyMemberView";
import { FamilyOwnerSection } from "./FamilyOwnerSection";
import { FAMILY_PAGE_PATH } from "./familyRoutes";

export function FamilySettingsPage() {
  const gt = useGT();

  return (
    <SettingsPageContainer>
      <FamilyOwnerSection />

      <SettingsSection
        id="family-membership"
        title={gt`This device`}
        description={gt`Join a family with a one-time key, edit your nickname and avatar, or manage your signed-in devices without pairing a T3 environment.`}
        headerAction={
          <Button size="xs" variant="outline" render={<Link to={FAMILY_PAGE_PATH} />}>
            <ExternalLinkIcon aria-hidden />
            <T>Open family view</T>
          </Button>
        }
        variant="plain"
      >
        <FamilyMemberView embedded />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
