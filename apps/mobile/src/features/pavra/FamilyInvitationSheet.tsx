import { useFormattingLocale } from "../../i18n/formattingLocale";
import { encodeFamilyKey } from "@t3tools/client-runtime/pavra/family";
import type { PavraFamilyInvitation } from "@t3tools/contracts/pavraFamily";
import { T, useGT } from "gt-react-native";
import { useMemo, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Notice } from "../../components/ui/Notice";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { useDeadlinePassed } from "../../lib/clock";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { describeFamilyTarget, formatFamilyTimestamp } from "./family.logic";
import { FamilyQrCode } from "./FamilyQrCode";

const COPY_FEEDBACK_MS = 1_500;

export function FamilyInvitationSheet(props: {
  readonly invitation: PavraFamilyInvitation;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const expiresAtMs = Date.parse(props.invitation.expiresAt);
  const expired = useDeadlinePassed(Number.isFinite(expiresAtMs) ? expiresAtMs : 0);
  const [copiedAtMs, setCopiedAtMs] = useState<number | null>(null);
  const copyFeedbackEnded = useDeadlinePassed(
    copiedAtMs === null ? null : copiedAtMs + COPY_FEEDBACK_MS,
  );
  const copied = copiedAtMs !== null && !copyFeedbackEnded;
  const isDeviceInvite = props.invitation.kind === "device";

  const encodedKey = useMemo(() => {
    try {
      return encodeFamilyKey(props.invitation);
    } catch {
      return null;
    }
  }, [props.invitation]);

  const target = useMemo(
    () => describeFamilyTarget(props.invitation.origin),
    [props.invitation.origin],
  );

  const handleCopy = async () => {
    if (!encodedKey || expired) return;
    const ok = await tryCopyTextWithHaptic(encodedKey, { target: "family invitation" });
    if (!ok) {
      Dialog.alert(gt`Could not copy`, gt`Try again.`);
      return;
    }
    setCopiedAtMs(Date.now());
  };

  return (
    <Sheet
      title={isDeviceInvite ? gt`Add another device` : gt`Family invitation`}
      onClose={props.onClose}
      androidInitiallyExpanded
    >
      <SheetScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 12, gap: 16 }}
      >
        {expired ? (
          <Notice
            tone="danger"
            icon="exclamationmark.triangle"
            message={gt`This invitation has expired. Create a new one to try again.`}
          />
        ) : encodedKey ? (
          <>
            <FamilyQrCode
              value={encodedKey}
              size={204}
              accessibilityLabel={
                isDeviceInvite
                  ? gt`QR code for adding another device`
                  : gt`QR code for family invitation`
              }
            />
            <View className="gap-1.5 rounded-2xl border border-border bg-card p-3.5">
              <Text textRole="footnote" className="font-t3-medium text-foreground">
                {isDeviceInvite
                  ? gt`Scan or paste this key on your new device, then confirm its 8-digit code here.`
                  : gt`Share this single-use key directly with one family member.`}
              </Text>
              <Text textRole="caption" className="text-foreground-muted">
                {gt`Expires ${{ time: formatFamilyTimestamp(props.invitation.expiresAt, locale) }}`}
              </Text>
              {target ? (
                <Text textRole="caption" className="font-mono text-foreground-muted">
                  {gt`Host ${{ hostId: target.shortHostId }} · ${{ relay: target.relayHost }}`}
                </Text>
              ) : null}
            </View>
            <Button
              fullWidth
              tone="primary"
              icon={copied ? "checkmark" : "doc.on.doc"}
              label={copied ? gt`Copied key` : gt`Copy invitation key`}
              onPress={() => void handleCopy()}
            />
            <Text textRole="caption" className="px-1 text-foreground-muted">
              <T>
                This key is shown only once and is not saved on disk. You can revoke it from the
                invitations list at any time.
              </T>
            </Text>
          </>
        ) : (
          <Notice
            tone="danger"
            icon="exclamationmark.triangle"
            message={gt`This invitation could not be encoded.`}
          />
        )}
        <Button fullWidth tone="secondary" label={gt`Done`} onPress={props.onClose} />
      </SheetScrollView>
    </Sheet>
  );
}
