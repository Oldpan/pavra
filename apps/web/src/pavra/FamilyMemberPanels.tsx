import {
  encodeFamilyCode,
  encodeFamilyKey,
  parseFamilyCode,
} from "@t3tools/client-runtime/pavra/family";
import {
  PAVRA_FAMILY_NAME_MAX,
  type PavraFamilyAvatar,
  type PavraFamilyDevice,
  type PavraFamilyInvitation,
  type PavraFamilyInviteInfo,
  type PavraFamilySession,
} from "@t3tools/contracts/pavraFamily";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, CopyIcon, CpuIcon, PlusIcon } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";

import { Alert, AlertDescription } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { QRCodeSvg } from "~/components/ui/qr-code";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { Separator } from "~/components/ui/separator";
import { toastManager } from "~/components/ui/toast";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useNowSecond } from "~/hooks/useNowSecond";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
import { familyErrorMessage, familyNameValidationMessage } from "./familyCopy";
import type { FamilyGatewaySyncSnapshot } from "./useFamilyGatewaySync";
import { formatFamilyConfirmationCode, isIsoExpired, validateFamilyName } from "./familyLogic";
import {
  FamilyAvatarPicker,
  FamilyConfirmAlertDialog,
  FamilyOriginSummary,
  FamilyQrCodeCard,
} from "./FamilySharedUi";

type PendingSession = Extract<PavraFamilySession, { readonly state: "pending" }>;

export type MemberConfirmAction =
  | { readonly kind: "revokeDevice"; readonly device: PavraFamilyDevice }
  | { readonly kind: "revokeInvite"; readonly inviteId: string }
  | { readonly kind: "logout"; readonly isLastDevice: boolean }
  | { readonly kind: "forgetLocal"; readonly locationKey: string | null };

export function FamilyPendingPanel({
  session,
  origin,
  transientError,
  logoutError,
  refreshing,
  cancelling,
  forgetting,
  onCheckStatus,
  onCancel,
  onRequestForgetLocal,
}: {
  readonly session: PendingSession;
  readonly origin: string | null;
  readonly transientError: string | null;
  readonly logoutError: string | null;
  readonly refreshing: boolean;
  readonly cancelling: boolean;
  readonly forgetting: boolean;
  readonly onCheckStatus: () => void;
  readonly onCancel: () => void;
  readonly onRequestForgetLocal: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowSecond();
  const expired = isIsoExpired(session.expiresAt, nowMs);
  const expiryText = formatExpiresInLabel(session.expiresAt, nowMs, m);
  const formattedCode = formatFamilyConfirmationCode(session.code);
  const qrValue = encodeFamilyCode(session.code);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    target: {
      target: "family-confirmation-code",
      unavailableMessage: msg("Clipboard is unavailable on this browser."),
      failureMessage: msg("Could not copy the confirmation code."),
    },
    onCopy: () => {
      toastManager.add({ type: "success", title: gt`Confirmation code copied` });
    },
  });

  return (
    <div className="grid gap-4">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-base font-semibold text-foreground">
            <T>Confirm this device</T>
          </h2>
          <p className="text-xs leading-relaxed text-muted-foreground">
            <T>
              Open Family on one of your already signed-in devices and enter this 8-digit code or
              scan the QR code. This page updates automatically.
            </T>
          </p>
        </div>
        <Badge size="sm" variant={expired ? "error" : "info"}>
          {expiryText}
        </Badge>
      </div>

      {origin ? <FamilyOriginSummary origin={origin} compact /> : null}

      {expired ? (
        <Alert variant="warning">
          <AlertDescription>
            <T>
              This confirmation request expired. Cancel setup and ask for a new device invitation on
              your signed-in device.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}

      {transientError ? (
        <Alert variant="warning">
          <AlertDescription>{transientError}</AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-col items-center gap-4 rounded-xl border border-border/80 bg-muted/20 p-5 text-center">
        <div className="inline-flex rounded-xl border border-border/60 bg-white p-3">
          <QRCodeSvg
            value={qrValue}
            size={180}
            level="M"
            marginSize={2}
            title={gt`Device confirmation QR code`}
            className="block max-w-full"
          />
        </div>
        <div className="grid gap-1">
          <span className="text-xs font-medium text-muted-foreground">
            <T>8-digit confirmation code</T>
          </span>
          <p
            aria-label={gt`Confirmation code`}
            className="font-mono text-2xl font-semibold tracking-widest text-foreground tabular-nums select-all"
          >
            {formattedCode}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={expired || cancelling || forgetting}
            onClick={() => copyToClipboard(session.code)}
          >
            {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
            {isCopied ? gt`Copied` : gt`Copy code`}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={refreshing || cancelling || forgetting}
            aria-busy={refreshing}
            onClick={onCheckStatus}
          >
            <RefreshIcon refreshing={refreshing} size="md" />
            <T>Check status</T>
          </Button>
        </div>
      </div>

      {logoutError ? (
        <Alert variant="warning">
          <AlertDescription>{logoutError}</AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="destructive-outline"
          disabled={cancelling || forgetting}
          aria-busy={cancelling}
          onClick={onCancel}
        >
          {cancelling ? gt`Cancelling…` : gt`Cancel setup`}
        </Button>
        {logoutError ? (
          <Button
            type="button"
            size="sm"
            variant="destructive-outline"
            disabled={cancelling || forgetting}
            aria-busy={forgetting}
            onClick={onRequestForgetLocal}
          >
            <T>Remove from this device</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function FamilyAddDeviceSection({
  invites,
  revealedInvitation,
  busyAction,
  onCreateDeviceInvite,
  onHideRevealed,
  onRequestRevokeInvite,
  onConfirmCode,
}: {
  readonly invites: readonly PavraFamilyInviteInfo[];
  readonly revealedInvitation: PavraFamilyInvitation | null;
  readonly busyAction: string | null;
  readonly onCreateDeviceInvite: () => void;
  readonly onHideRevealed: () => void;
  readonly onRequestRevokeInvite: (inviteId: string) => void;
  readonly onConfirmCode: (code: string) => Promise<string | null>;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowSecond();
  const codeFieldId = useId();
  const codeErrorId = useId();
  const [confirmCodeInput, setConfirmCodeInput] = useState("");
  const [confirmCodeError, setConfirmCodeError] = useState<string | null>(null);

  const busy = busyAction !== null;
  const activeDeviceInvites = invites.filter((invite) => !isIsoExpired(invite.expiresAt, nowMs));
  const hasActiveDeviceInvite = activeDeviceInvites.length > 0;
  const revealedKey = revealedInvitation ? encodeFamilyKey(revealedInvitation) : null;

  const handleConfirmSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const parsedCode = parseFamilyCode(confirmCodeInput);
    if (parsedCode === null) {
      setConfirmCodeError(gt`Enter the 8-digit confirmation code shown on your new device.`);
      return;
    }
    setConfirmCodeError(null);
    const error = await onConfirmCode(parsedCode);
    if (error !== null) {
      setConfirmCodeError(error);
      return;
    }
    setConfirmCodeInput("");
    setConfirmCodeError(null);
  };

  return (
    <section className="grid gap-4 rounded-xl border border-border/80 bg-card/40 p-4">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <h3 className="text-sm font-medium text-foreground">
            <T>Add another device</T>
          </h3>
          <p className="text-xs leading-relaxed text-muted-foreground">
            <T>
              Generate a one-time device invitation, then enter the 8-digit code shown on the new
              device to approve it.
            </T>
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy || hasActiveDeviceInvite}
          aria-busy={busyAction === "inviteDevice"}
          onClick={onCreateDeviceInvite}
        >
          <PlusIcon aria-hidden />
          <T>Invite new device</T>
        </Button>
      </div>

      {revealedInvitation && revealedKey ? (
        <FamilyQrCodeCard
          value={revealedKey}
          expiresAt={revealedInvitation.expiresAt}
          qrTitle={gt`New device invitation QR code`}
          heading={<T>One-time device invitation</T>}
          description={
            <T>Scan or paste this key on your new device, then confirm its 8-digit code below.</T>
          }
          copyLabel={gt`Copy key`}
          copyTargetName="family-device-invitation-key"
          revealTitle={gt`Device invitation key`}
          revealDescription={gt`Paste this one-time key on your new device.`}
          footerActions={
            <Button type="button" size="sm" variant="ghost" onClick={onHideRevealed}>
              <T>Hide</T>
            </Button>
          }
        />
      ) : null}

      {invites.length > 0 ? (
        <div className="grid gap-1.5">
          <p className="text-xs font-medium text-muted-foreground">
            <T>Pending device invitations</T>
          </p>
          <ul className="divide-y divide-border/70 rounded-lg border border-border/70 bg-background/60">
            {invites.map((invite) => {
              const expired = isIsoExpired(invite.expiresAt, nowMs);
              return (
                <li
                  key={invite.id}
                  className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-2"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="text-xs font-medium text-foreground">
                      <T>Device invitation</T>
                    </span>
                    <Badge size="sm" variant={expired ? "error" : "secondary"}>
                      {formatExpiresInLabel(invite.expiresAt, nowMs, m)}
                    </Badge>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive-outline"
                    disabled={busy}
                    onClick={() => onRequestRevokeInvite(invite.id)}
                  >
                    <T context="verb, revokes a pending invitation">Revoke</T>
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <Separator />

      <form
        className="grid gap-2.5"
        onSubmit={(event) => void handleConfirmSubmit(event)}
        noValidate
      >
        <label htmlFor={codeFieldId} className="text-xs font-medium text-foreground">
          <T>Confirm a waiting device with its 8-digit code</T>
        </label>
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-44 flex-1">
            <Input
              id={codeFieldId}
              nativeInput
              font="mono"
              value={confirmCodeInput}
              disabled={busy}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              inputMode="numeric"
              aria-invalid={confirmCodeError !== null}
              aria-describedby={confirmCodeError !== null ? codeErrorId : undefined}
              placeholder={gt`1234 5678`}
              onChange={(event) => {
                setConfirmCodeInput(event.currentTarget.value);
                setConfirmCodeError(null);
              }}
            />
          </div>
          <Button
            type="submit"
            size="sm"
            disabled={busy || confirmCodeInput.trim().length === 0}
            aria-busy={busyAction === "confirm"}
          >
            {busyAction === "confirm" ? gt`Confirming…` : gt`Confirm device`}
          </Button>
        </div>
        {confirmCodeError ? (
          <p id={codeErrorId} role="alert" className="text-xs text-destructive">
            {confirmCodeError}
          </p>
        ) : null}
      </form>
    </section>
  );
}

export function EditProfileDialog({
  initialName,
  initialAvatar,
  busy,
  onClose,
  onSave,
}: {
  readonly initialName: string;
  readonly initialAvatar: PavraFamilyAvatar;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onSave: (name: string, avatar: PavraFamilyAvatar) => Promise<string | null>;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const nameFieldId = useId();
  const errorId = useId();
  const [name, setName] = useState(initialName);
  const [avatar, setAvatar] = useState<PavraFamilyAvatar>(initialAvatar);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const validation = validateFamilyName(name);
    if (!validation.ok) {
      setError(familyNameValidationMessage(validation.reason, m));
      return;
    }
    setError(null);
    const saveError = await onSave(validation.value, avatar);
    if (saveError !== null) setError(saveError);
  };

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Edit family profile</T>
          </DialogTitle>
          <DialogDescription>
            <T>Update the nickname or optional avatar shown to your family.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => void handleSubmit(event)}
            noValidate
          >
            <div className="space-y-1.5">
              <div className="flex items-baseline justify-between gap-2">
                <label htmlFor={nameFieldId} className="text-sm font-medium text-foreground">
                  <T>Nickname</T>
                </label>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {name.trim().length}/{PAVRA_FAMILY_NAME_MAX}
                </span>
              </div>
              <Input
                id={nameFieldId}
                nativeInput
                value={name}
                disabled={busy}
                maxLength={PAVRA_FAMILY_NAME_MAX}
                autoComplete="off"
                aria-invalid={error !== null}
                aria-describedby={error !== null ? errorId : undefined}
                onChange={(event) => {
                  setName(event.currentTarget.value);
                  setError(null);
                }}
              />
              {error ? (
                <p id={errorId} role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <p className="text-sm font-medium text-foreground">
                <T>Avatar (optional)</T>
              </p>
              <FamilyAvatarPicker value={avatar} disabled={busy} onChange={setAvatar} />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} size="sm" disabled={busy} aria-busy={busy}>
            {busy ? gt`Saving…` : gt`Save changes`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function MemberConfirmDialog({
  action,
  busy,
  onConfirm,
  onClose,
}: {
  readonly action: MemberConfirmAction | null;
  readonly busy: boolean;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  if (action === null) return null;
  if (action.kind === "revokeDevice") {
    return (
      <FamilyConfirmAlertDialog
        open
        title={gt`Remove ${{ device: action.device.label }}?`}
        description={gt`This device will lose family access immediately and will need a new device invitation to sign in again.`}
        confirmLabel={gt`Remove device`}
        busy={busy}
        onConfirm={onConfirm}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      />
    );
  }
  if (action.kind === "revokeInvite") {
    return (
      <FamilyConfirmAlertDialog
        open
        title={gt`Revoke device invitation?`}
        description={gt`Any device holding this invitation key will no longer be able to use it.`}
        confirmLabel={gt`Revoke invitation`}
        busy={busy}
        onConfirm={onConfirm}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      />
    );
  }
  if (action.kind === "forgetLocal") {
    return (
      <FamilyConfirmAlertDialog
        open
        title={gt`Remove saved family on this device?`}
        description={gt`This only clears the saved family on this device and does not revoke your registration on the host. Remove the old device from another signed-in device or ask the host owner to remove it.`}
        confirmLabel={gt`Remove from this device`}
        busy={busy}
        onConfirm={onConfirm}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      />
    );
  }
  return (
    <FamilyConfirmAlertDialog
      open
      title={
        action.isLastDevice
          ? gt`Sign out and remove your last device?`
          : gt`Sign out of this device?`
      }
      description={
        action.isLastDevice
          ? gt`This is your only signed-in device. Signing out will remove your family membership and revoke any pending device invitations. You will need a new invitation from the host to join again.`
          : gt`This device will lose family access immediately. Your other signed-in devices will stay connected.`
      }
      confirmLabel={action.isLastDevice ? gt`Sign out and leave family` : gt`Sign out`}
      busy={busy}
      onConfirm={onConfirm}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    />
  );
}

export function FamilySharedModelsSection({
  snapshot,
  onSyncNow,
}: {
  readonly snapshot: FamilyGatewaySyncSnapshot;
  readonly onSyncNow: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  if (snapshot.localEnvironmentId === null) {
    return null;
  }

  const channelCount = snapshot.status?.channelCount ?? 0;
  const active = snapshot.status?.active === true;
  const unsupported = snapshot.unsupported === true;
  const coordinatorName = snapshot.status?.coordinatorName ?? null;
  const errorText = unsupported
    ? null
    : snapshot.errorCode !== null
      ? familyErrorMessage(snapshot.errorCode, m)
      : (snapshot.status?.lastError ?? null);

  return (
    <section className="grid gap-3 rounded-xl border border-border/80 bg-card/40 p-4">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-foreground">
              <T>Shared models</T>
            </h3>
            <Badge
              size="sm"
              variant={
                snapshot.syncing ? "info" : active ? "success" : errorText ? "warning" : "secondary"
              }
            >
              {snapshot.syncing
                ? gt`Syncing…`
                : active
                  ? gt`${plural(
                      { count: channelCount },
                      {
                        one: part`${{ count: channelCount }} channel`,
                        other: part`${{ count: channelCount }} channels`,
                      },
                    )}`
                  : unsupported
                    ? gt`Unavailable`
                    : gt`Not synced`}
            </Badge>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {active ? (
              coordinatorName ? (
                <T>
                  Shared Codex model channels from <Var>{coordinatorName}</Var> are ready on this
                  computer.
                </T>
              ) : (
                <T>Shared family Codex model channels are ready on this computer.</T>
              )
            ) : unsupported ? (
              <T>Coordinator does not support shared models yet.</T>
            ) : (
              <T>
                Sync shared OpenAI model channels from your family coordinator to use Codex CLI
                without manual API key setup.
              </T>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={snapshot.syncing}
            aria-busy={snapshot.syncing}
            onClick={onSyncNow}
          >
            <RefreshIcon refreshing={snapshot.syncing} size="md" />
            <T>Sync shared models</T>
          </Button>
          <Button
            size="xs"
            variant="outline"
            render={
              <Link
                to="/settings/providers"
                search={{ environmentId: snapshot.localEnvironmentId }}
              />
            }
          >
            <CpuIcon aria-hidden />
            <T>Provider settings</T>
          </Button>
        </div>
      </div>

      {errorText ? (
        <Alert variant="warning">
          <AlertDescription>{errorText}</AlertDescription>
        </Alert>
      ) : null}
    </section>
  );
}
