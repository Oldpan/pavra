import { parseFamilyKey } from "@t3tools/client-runtime/pavra/family";
import {
  PAVRA_FAMILY_DEVICE_LABEL_MAX,
  PAVRA_FAMILY_NAME_MAX,
  type PavraFamilyAvatar,
  type PavraFamilyInvitation,
} from "@t3tools/contracts/pavraFamily";
import { T, useGT, useMessages } from "gt-react";
import { InfoIcon, KeyRoundIcon } from "lucide-react";
import { useId, useState } from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { isElectron } from "~/env";
import { useNowSecond } from "~/hooks/useNowSecond";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
import {
  familyDeviceLabelValidationMessage,
  familyErrorMessage,
  familyNameValidationMessage,
} from "./familyCopy";
import {
  defaultFamilyDeviceLabel,
  isIsoExpired,
  isOrdinaryPairingInput,
  validateFamilyDeviceLabel,
  validateFamilyName,
} from "./familyLogic";
import { FamilyAvatarPicker, FamilyOriginSummary } from "./FamilySharedUi";

export interface FamilySignedOutNotice {
  readonly variant: "info" | "warning" | "error";
  readonly text: string;
}

export type FamilyJoinSubmitInput =
  | {
      readonly kind: "join";
      readonly name: string;
      readonly avatar: PavraFamilyAvatar;
      readonly label: string;
    }
  | { readonly kind: "claim"; readonly label: string };

function initialDeviceLabel(): string {
  return defaultFamilyDeviceLabel({
    isElectron,
    platform: typeof navigator === "undefined" ? "" : navigator.platform,
    userAgent: typeof navigator === "undefined" ? "" : navigator.userAgent,
  });
}

export function FamilyJoinPanel({
  embedded,
  notice,
  busy,
  onDismissNotice,
  onSubmit,
}: {
  readonly embedded: boolean;
  readonly notice: FamilySignedOutNotice | null;
  readonly busy: boolean;
  readonly onDismissNotice: () => void;
  readonly onSubmit: (
    invitation: PavraFamilyInvitation,
    input: FamilyJoinSubmitInput,
  ) => Promise<string | null>;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowSecond();
  const keyFieldId = useId();
  const keyErrorId = useId();
  const nameFieldId = useId();
  const nameErrorId = useId();
  const labelFieldId = useId();
  const labelErrorId = useId();

  // Kept in memory only; unmounting on successful join/claim drops rawKey automatically.
  const [rawKey, setRawKey] = useState("");
  const [joinName, setJoinName] = useState("");
  const [joinAvatar, setJoinAvatar] = useState<PavraFamilyAvatar>(null);
  const [deviceLabel, setDeviceLabel] = useState(initialDeviceLabel);
  const [attempted, setAttempted] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const trimmedKey = rawKey.trim();
  const parsed = trimmedKey.length > 0 ? parseFamilyKey(trimmedKey) : null;
  const ordinaryPairing =
    trimmedKey.length > 0 && parsed === null && isOrdinaryPairingInput(trimmedKey);
  const invalidKey = trimmedKey.length > 0 && parsed === null && !ordinaryPairing;
  const expired = parsed !== null && isIsoExpired(parsed.expiresAt, nowMs);

  const nameValidation = parsed?.kind === "join" ? validateFamilyName(joinName) : null;
  const showNameError =
    parsed?.kind === "join" &&
    nameValidation !== null &&
    !nameValidation.ok &&
    (attempted || joinName.length > 0);
  const labelValidation = validateFamilyDeviceLabel(deviceLabel);
  const showLabelError = !labelValidation.ok && (attempted || deviceLabel.length > 0);

  const canSubmit =
    !busy &&
    parsed !== null &&
    !expired &&
    labelValidation.ok &&
    (parsed.kind !== "join" || (nameValidation !== null && nameValidation.ok));

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setAttempted(true);
    setSubmitError(null);
    if (parsed === null) return;
    if (expired) {
      setSubmitError(familyErrorMessage("expired", m));
      return;
    }
    if (!labelValidation.ok) return;
    if (parsed.kind === "join") {
      if (nameValidation === null || !nameValidation.ok) return;
      const error = await onSubmit(parsed, {
        kind: "join",
        name: nameValidation.value,
        avatar: joinAvatar,
        label: labelValidation.value,
      });
      if (error !== null) setSubmitError(error);
      return;
    }
    const error = await onSubmit(parsed, { kind: "claim", label: labelValidation.value });
    if (error !== null) setSubmitError(error);
  };

  return (
    <form className="grid gap-4" onSubmit={(event) => void handleSubmit(event)} noValidate>
      {notice ? (
        <Alert variant={notice.variant}>
          <AlertDescription>{notice.text}</AlertDescription>
          <AlertAction>
            <Button type="button" size="xs" variant="ghost" onClick={onDismissNotice}>
              <T>Dismiss</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={keyFieldId} className="text-sm font-medium text-foreground">
            <T>Family invitation key</T>
          </label>
          {rawKey.length > 0 ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setRawKey("");
                setSubmitError(null);
              }}
            >
              <T context="verb, clears an input field">Clear</T>
            </Button>
          ) : null}
        </div>
        <Textarea
          id={keyFieldId}
          rows={embedded ? 3 : 4}
          value={rawKey}
          disabled={busy}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={ordinaryPairing || invalidKey}
          aria-describedby={ordinaryPairing || invalidKey ? keyErrorId : undefined}
          placeholder={gt`Paste a PAVRA-FAMILY-1 invitation key`}
          onChange={(event) => {
            setRawKey(event.currentTarget.value);
            setSubmitError(null);
          }}
        />
        {ordinaryPairing ? (
          <Alert id={keyErrorId} variant="error" size="compact">
            <AlertDescription>
              <T>
                This looks like an ordinary environment pairing link. Paste a Pavra family
                invitation key instead.
              </T>
            </AlertDescription>
          </Alert>
        ) : invalidKey ? (
          <Alert id={keyErrorId} variant="error" size="compact">
            <AlertDescription>
              <T>This invitation key is invalid. Check that you pasted the complete key.</T>
            </AlertDescription>
          </Alert>
        ) : null}
      </div>

      {parsed ? (
        <div className="grid gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Badge size="sm" variant="info">
              <KeyRoundIcon aria-hidden />
              {parsed.kind === "join" ? <T>New member invitation</T> : <T>New device invitation</T>}
            </Badge>
            <Badge size="sm" variant={expired ? "error" : "secondary"}>
              {formatExpiresInLabel(parsed.expiresAt, nowMs, m)}
            </Badge>
          </div>

          <FamilyOriginSummary origin={parsed.origin} />

          <Alert variant="info" size="compact">
            <InfoIcon aria-hidden />
            <AlertTitle>
              <T>Access scope</T>
            </AlertTitle>
            <AlertDescription>
              <span>
                <T>
                  Joining grants a Pavra family identity on this device only. It does not create a
                  T3 account, environment session, or terminal access.
                </T>
              </span>
              <span>
                <T>
                  The host owner can view and intervene in tasks run through the family service.
                </T>
              </span>
            </AlertDescription>
          </Alert>

          {expired ? (
            <Alert variant="warning" size="compact">
              <AlertDescription>
                <T>This invitation has expired. Ask for a new one-time invitation key.</T>
              </AlertDescription>
            </Alert>
          ) : null}

          {parsed.kind === "join" ? (
            <>
              <div className="space-y-1.5">
                <div className="flex items-baseline justify-between gap-2">
                  <label htmlFor={nameFieldId} className="text-sm font-medium text-foreground">
                    <T>Nickname</T>
                  </label>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {joinName.trim().length}/{PAVRA_FAMILY_NAME_MAX}
                  </span>
                </div>
                <Input
                  id={nameFieldId}
                  nativeInput
                  value={joinName}
                  disabled={busy}
                  maxLength={PAVRA_FAMILY_NAME_MAX}
                  autoComplete="off"
                  aria-invalid={showNameError}
                  aria-describedby={showNameError ? nameErrorId : undefined}
                  placeholder={gt`How should your family see you?`}
                  onChange={(event) => {
                    setJoinName(event.currentTarget.value);
                    setSubmitError(null);
                  }}
                />
                {showNameError && nameValidation !== null && !nameValidation.ok ? (
                  <p id={nameErrorId} role="alert" className="text-xs text-destructive">
                    {familyNameValidationMessage(nameValidation.reason, m)}
                  </p>
                ) : null}
              </div>

              <div className="space-y-1.5">
                <p className="text-sm font-medium text-foreground">
                  <T>Avatar (optional)</T>
                </p>
                <FamilyAvatarPicker value={joinAvatar} disabled={busy} onChange={setJoinAvatar} />
              </div>
            </>
          ) : (
            <p className="text-xs leading-relaxed text-muted-foreground">
              <T>
                After continuing, this device will display an 8-digit code and QR code for you to
                confirm from an already signed-in device.
              </T>
            </p>
          )}

          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between gap-2">
              <label htmlFor={labelFieldId} className="text-sm font-medium text-foreground">
                <T>Device label</T>
              </label>
              <span className="text-xs text-muted-foreground tabular-nums">
                {deviceLabel.trim().length}/{PAVRA_FAMILY_DEVICE_LABEL_MAX}
              </span>
            </div>
            <Input
              id={labelFieldId}
              nativeInput
              value={deviceLabel}
              disabled={busy}
              maxLength={PAVRA_FAMILY_DEVICE_LABEL_MAX}
              autoComplete="off"
              aria-invalid={showLabelError}
              aria-describedby={showLabelError ? labelErrorId : undefined}
              placeholder={gt`Mac, Web, or another short label`}
              onChange={(event) => {
                setDeviceLabel(event.currentTarget.value);
                setSubmitError(null);
              }}
            />
            {showLabelError && !labelValidation.ok ? (
              <p id={labelErrorId} role="alert" className="text-xs text-destructive">
                {familyDeviceLabelValidationMessage(labelValidation.reason, m)}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      {submitError ? (
        <Alert variant="error">
          <AlertDescription>{submitError}</AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={!canSubmit} aria-busy={busy}>
          {busy
            ? gt`Connecting…`
            : parsed?.kind === "device"
              ? gt`Continue on this device`
              : gt`Join family`}
        </Button>
      </div>
    </form>
  );
}
