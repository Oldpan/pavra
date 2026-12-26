import { PAVRA_FAMILY_AVATARS, type PavraFamilyAvatar } from "@t3tools/contracts/pavraFamily";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, CopyIcon, ShieldIcon, UserIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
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
import { QRCodeSvg } from "~/components/ui/qr-code";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useNowSecond } from "~/hooks/useNowSecond";
import { cn } from "~/lib/utils";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
import { FAMILY_AVATAR_LABELS } from "./familyCopy";
import { describeFamilyOrigin, isIsoExpired } from "./familyLogic";

export function FamilyAvatarBadge({
  avatar,
  size = "md",
}: {
  readonly avatar: PavraFamilyAvatar;
  readonly size?: "sm" | "md" | "lg";
}) {
  const sizeClass =
    size === "lg" ? "size-12 text-2xl" : size === "sm" ? "size-8 text-base" : "size-10 text-xl";
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted/60 text-foreground select-none",
        sizeClass,
      )}
    >
      {avatar ?? (
        <UserIcon
          className={
            size === "sm" ? "size-4 text-muted-foreground" : "size-5 text-muted-foreground"
          }
        />
      )}
    </span>
  );
}

export function FamilyAvatarPicker({
  value,
  disabled = false,
  onChange,
}: {
  readonly value: PavraFamilyAvatar;
  readonly disabled?: boolean;
  readonly onChange: (next: PavraFamilyAvatar) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div
      role="radiogroup"
      aria-label={gt`Choose an optional avatar`}
      className="flex flex-wrap gap-1.5"
    >
      <button
        type="button"
        role="radio"
        aria-checked={value === null}
        disabled={disabled}
        onClick={() => onChange(null)}
        className={cn(
          "inline-flex h-9 items-center justify-center rounded-lg border px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
          value === null
            ? "border-primary bg-primary/10 text-foreground"
            : "border-border bg-background text-muted-foreground hover:bg-accent/50 hover:text-foreground",
        )}
      >
        <T context="avatar choice meaning no avatar selected">None</T>
      </button>
      {PAVRA_FAMILY_AVATARS.map((emoji) => {
        const selected = value === emoji;
        return (
          <button
            key={emoji}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={m(FAMILY_AVATAR_LABELS[emoji])}
            disabled={disabled}
            onClick={() => onChange(emoji)}
            className={cn(
              "inline-flex size-9 items-center justify-center rounded-lg border text-lg transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
              selected
                ? "border-primary bg-primary/10"
                : "border-border bg-background hover:bg-accent/50",
            )}
          >
            <span aria-hidden>{emoji}</span>
          </button>
        );
      })}
    </div>
  );
}

export function FamilyOriginSummary({
  origin,
  compact = false,
}: {
  readonly origin: string;
  readonly compact?: boolean;
}) {
  const description = describeFamilyOrigin(origin);
  if (description === null) return null;
  if (compact) {
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <ShieldIcon aria-hidden className="size-3.5 shrink-0" />
          <T>Encrypted relay</T>
        </span>
        <span className="truncate font-mono text-foreground/85">{description.relayHost}</span>
        <span className="font-mono text-muted-foreground/90">{description.hostFingerprint}</span>
      </div>
    );
  }
  return (
    <div className="grid gap-1.5 rounded-xl border border-border/70 bg-muted/30 px-3.5 py-3 text-xs">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">
          <T>Pinned family host</T>
        </span>
        <Badge size="sm" variant="secondary">
          <ShieldIcon aria-hidden className="size-3" />
          <T>Pavra encrypted relay</T>
        </Badge>
      </div>
      <div className="grid gap-1 text-muted-foreground">
        <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <span>
            <T>Relay</T>
          </span>
          <span className="min-w-0 break-all font-mono text-foreground/90">
            {description.relayHost}
          </span>
        </div>
        <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <span>
            <T>Host fingerprint</T>
          </span>
          <span className="min-w-0 break-all font-mono text-foreground/90">
            {description.hostFingerprint}
          </span>
        </div>
      </div>
    </div>
  );
}

export function FamilyQrCodeCard({
  value,
  origin,
  expiresAt,
  qrTitle,
  heading,
  description,
  copyLabel,
  copyTargetName,
  revealTitle,
  revealDescription,
  footerActions,
}: {
  readonly value: string;
  readonly origin?: string;
  readonly expiresAt: string;
  readonly qrTitle: string;
  readonly heading: ReactNode;
  readonly description: ReactNode;
  readonly copyLabel: string;
  readonly copyTargetName: string;
  readonly revealTitle: string;
  readonly revealDescription: string;
  readonly footerActions?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowSecond();
  const expired = isIsoExpired(expiresAt, nowMs);
  const expiryText = formatExpiresInLabel(expiresAt, nowMs, m);
  const [revealOpen, setRevealOpen] = useState(false);

  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    target: {
      target: copyTargetName,
      unavailableMessage: msg("Clipboard is unavailable on this browser."),
      failureMessage: msg("Could not copy to the clipboard."),
    },
    onCopy: () => {
      toastManager.add({ type: "success", title: gt`Copied to clipboard` });
    },
    onError: () => {
      setRevealOpen(true);
    },
  });

  return (
    <>
      <div className="grid gap-3 rounded-xl border border-border/80 bg-muted/20 p-4">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <h3 className="text-sm font-medium text-foreground">{heading}</h3>
            <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
          </div>
          <Badge size="sm" variant={expired ? "error" : "secondary"}>
            {expiryText}
          </Badge>
        </div>

        {origin ? <FamilyOriginSummary origin={origin} /> : null}

        <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-center">
          <div className="inline-flex shrink-0 rounded-xl border border-border/60 bg-white p-2.5">
            <QRCodeSvg
              value={value}
              size={168}
              level="M"
              marginSize={2}
              title={qrTitle}
              className="block max-w-full"
            />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-2.5">
            <p className="text-xs leading-relaxed text-muted-foreground">
              <T>
                Keep this single-use key private. Never post it in public chats, screenshots, or
                browser links.
              </T>
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={expired}
                onClick={() => copyToClipboard(value)}
              >
                {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                {isCopied ? gt`Copied` : copyLabel}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={expired}
                onClick={() => setRevealOpen(true)}
              >
                <T>Show text</T>
              </Button>
              {footerActions}
            </div>
          </div>
        </div>
      </div>

      <Dialog open={revealOpen} onOpenChange={setRevealOpen}>
        <DialogPopup className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{revealTitle}</DialogTitle>
            <DialogDescription>{revealDescription}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-2">
              <Textarea
                readOnly
                rows={4}
                value={value}
                aria-label={revealTitle}
                onFocus={(event) => event.currentTarget.select()}
              />
              <p className="text-xs text-muted-foreground">
                <T>
                  Status: <Var>{expiryText}</Var>
                </T>
              </p>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => copyToClipboard(value)}
            >
              {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
              {isCopied ? gt`Copied` : copyLabel}
            </Button>
            <Button type="button" size="sm" onClick={() => setRevealOpen(false)}>
              <T>Done</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

export function FamilyConfirmAlertDialog({
  open,
  title,
  description,
  confirmLabel,
  busy = false,
  destructive = true,
  onConfirm,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly busy?: boolean;
  readonly destructive?: boolean;
  readonly onConfirm: () => void;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!busy) onOpenChange(nextOpen);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" size="sm" disabled={busy} />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            type="button"
            size="sm"
            variant={destructive ? "destructive" : "default"}
            disabled={busy}
            aria-busy={busy}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
