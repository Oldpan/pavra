import {
  createDeliveryRouteAtom,
  clearDeliveryRefusal,
  deliveryRefusalKey,
  refusedDeliveriesAtom,
  createRpcCommands,
  isExpectedLiveRoute,
} from "@t3tools/client-runtime/pavra/deliveryAccess";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  canStartDeliveryMode,
  deliveryContextScopeKey,
  deliveryFileActions,
  type DeliveryRoute,
  type DeliveryTransferMode,
} from "@t3tools/client-runtime/pavra/deliveryRoute";
import type { WorkDraft } from "@t3tools/client-runtime/pavra/workspace";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PavraTaskDelivery } from "@t3tools/contracts/pavraAssistant";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { pavraWorkCopy } from "@t3tools/shared/pavra/workCopy";
import { useMessages } from "gt-react";
import {
  CalendarClockIcon,
  CheckCircle2Icon,
  ClockIcon,
  CloudIcon,
  DownloadIcon,
  EyeIcon,
  FileTextIcon,
  ImageIcon,
  RotateCwIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { environmentCatalog } from "~/connection/catalog";
import { environmentPresentations } from "~/state/presentation";
import { projectEnvironment } from "~/state/projects";
import { environmentSession } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAssistantSession } from "./AssistantActions";
import {
  deliveryKey,
  deliveryProgressPercent,
  executeWebDeliveryTransfer,
  isSafeWebInlineImageDelivery,
  matchesAssistantThread,
  safeDeliveryBasename,
  shortChecksum,
  triggerWebAttachmentDownload,
  type FollowUpWorkActions,
  type VerifiedWebDelivery,
  type WebDeliveryRpcCommands,
} from "./AssistantDeliveries.logic";

type DeliveryItemState =
  | {
      readonly phase: "fetching";
      readonly mode: DeliveryTransferMode;
      readonly received: number;
      readonly previousVerified: {
        readonly artifact: VerifiedWebDelivery;
        readonly hostCopyKept: boolean;
      } | null;
    }
  | {
      readonly phase: "verified";
      readonly artifact: VerifiedWebDelivery;
      readonly previewUrl: string | null;
      readonly saveFailed: boolean;
      readonly hostCopyKept: boolean;
    }
  | {
      readonly phase: "failed";
      readonly mode: DeliveryTransferMode;
    };

const deliveryRouteAtom = createDeliveryRouteAtom({
  catalog: environmentCatalog.catalogValueAtom,
  presentations: environmentPresentations.presentationsAtom,
  canFetch: (id) => projectEnvironment.pavraFetchDelivery.permissionAtom(id),
  canAuthorize: (id) => projectEnvironment.pavraAuthorizeDelivery.permissionAtom(id),
  session: (id) => environmentSession.sessionStateAtom(id),
});

function createObjectUrlSafely(blob: Blob): string | null {
  try {
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

function revokeObjectUrlSafely(url: string): void {
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Ignore revoke failures during unmount cleanup.
  }
}

export function AssistantDeliveriesSection({
  threadRef,
  taskId,
  machineId = null,
  machineIdMismatch = false,
  crossChatTask = false,
  deliveries,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly taskId: string;
  readonly machineId?: string | null;
  readonly machineIdMismatch?: boolean;
  readonly crossChatTask?: boolean;
  readonly deliveries: readonly PavraTaskDelivery[];
}) {
  const session = useAssistantSession();
  const sessionAllowed =
    matchesAssistantThread(session, threadRef) && session.deliveriesSupported === true;
  const routeAtom = deliveryRouteAtom(
    threadRef.environmentId,
    machineId,
    machineIdMismatch,
    sessionAllowed,
    crossChatTask,
  );
  const route = useAtomValue(routeAtom);
  const registry = useContext(RegistryContext);
  const authorizeDelivery = useAtomCommand(projectEnvironment.pavraAuthorizeDelivery, {
    reportFailure: false,
  });
  const readMemberDelivery = useAtomCommand(projectEnvironment.pavraReadMemberDelivery, {
    reportFailure: false,
  });
  const fetchDelivery = useAtomCommand(projectEnvironment.pavraFetchDelivery, {
    reportFailure: false,
  });

  const scopeKey = deliveryContextScopeKey({
    threadRef,
    taskId,
    machineId,
    route,
  });

  return (
    <AssistantDeliveriesList
      key={scopeKey}
      threadRef={threadRef}
      taskId={taskId}
      machineId={machineId}
      deliveries={deliveries}
      route={route}
      readLiveRoute={() => registry.get(routeAtom)}
      commands={createRpcCommands({
        registry,
        threadRef,
        authorize: authorizeDelivery,
        readMember: readMemberDelivery,
        fetchDelivery,
      })}
    />
  );
}

export function AssistantDeliveriesList({
  threadRef,
  taskId,
  machineId,
  deliveries,
  route,
  readLiveRoute,
  commands,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly taskId: string;
  readonly machineId: string | null;
  readonly deliveries: readonly PavraTaskDelivery[];
  readonly route: DeliveryRoute;
  readonly readLiveRoute: () => DeliveryRoute;
  readonly commands: WebDeliveryRpcCommands;
}) {
  const m = useMessages();
  const wcopy = pavraWorkCopy(m);

  const registry = useContext(RegistryContext);
  const refused = useAtomValue(refusedDeliveriesAtom);
  const [items, setItems] = useState<Readonly<Record<string, DeliveryItemState>>>({});
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const activeTransferRef = useRef<{
    readonly key: string;
    readonly controller: AbortController;
  } | null>(null);
  const savingRef = useRef(new Set<string>());
  const previewUrlsRef = useRef(new Map<string, string>());
  const downloadCleanupsRef = useRef(new Set<() => void>());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Abort active delivery transfer and revoke object URLs on unmount, chat/environment switch, or denial.
  useEffect(() => {
    mountedRef.current = true;
    const saving = savingRef.current;
    const previewUrls = previewUrlsRef.current;
    const downloadCleanups = downloadCleanupsRef.current;
    return () => {
      mountedRef.current = false;
      activeTransferRef.current?.controller.abort();
      activeTransferRef.current = null;
      saving.clear();
      for (const url of previewUrls.values()) {
        revokeObjectUrlSafely(url);
      }
      previewUrls.clear();
      for (const cleanup of downloadCleanups) {
        cleanup();
      }
      downloadCleanups.clear();
    };
  }, []);

  const canPreviewOrSave = () => {
    if (!mountedRef.current) return false;
    const live = readLiveRoute();
    return live.kind !== "denied" && live.kind !== "resolving";
  };

  const registerDownloadCleanup = (cleanup: () => void) => {
    downloadCleanupsRef.current.add(cleanup);
    return () => {
      downloadCleanupsRef.current.delete(cleanup);
    };
  };

  const revokePreviewFor = (key: string) => {
    const existing = previewUrlsRef.current.get(key);
    if (existing !== undefined) {
      previewUrlsRef.current.delete(key);
      revokeObjectUrlSafely(existing);
    }
  };

  const cancelTransfer = (key: string) => {
    const active = activeTransferRef.current;
    if (active?.key === key) {
      activeTransferRef.current = null;
      active.controller.abort();
      setActiveKey(null);
    }
    setItems((current) => {
      const entry = current[key];
      if (!entry || entry.phase !== "fetching") return current;
      if (entry.previousVerified !== null) {
        return {
          ...current,
          [key]: {
            phase: "verified",
            artifact: entry.previousVerified.artifact,
            previewUrl: null,
            saveFailed: false,
            hostCopyKept: entry.previousVerified.hostCopyKept,
          },
        };
      }
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const startTransfer = async (file: PavraTaskDelivery, mode: DeliveryTransferMode) => {
    const key = deliveryKey(file);
    if (activeTransferRef.current !== null || !mountedRef.current) return;
    const liveAtStart = readLiveRoute();
    const refusalKey = deliveryRefusalKey(threadRef, taskId, file.id);
    if (
      liveAtStart.kind === "resolving" ||
      liveAtStart.machineId !== machineId ||
      !isExpectedLiveRoute(liveAtStart, mode, route) ||
      (mode !== "direct" && registry.get(refusedDeliveriesAtom).has(refusalKey))
    )
      return;

    revokePreviewFor(key);
    const controller = new AbortController();
    activeTransferRef.current = { key, controller };
    setActiveKey(key);
    setItems((current) => {
      const existing = current[key];
      const previousVerified =
        existing?.phase === "verified"
          ? { artifact: existing.artifact, hostCopyKept: existing.hostCopyKept }
          : null;
      return {
        ...current,
        [key]: { phase: "fetching", mode, received: 0, previousVerified },
      };
    });

    const checkContext = () =>
      mountedRef.current &&
      isExpectedLiveRoute(readLiveRoute(), mode, liveAtStart) &&
      (mode === "direct" || !registry.get(refusedDeliveriesAtom).has(refusalKey));

    const outcome = await executeWebDeliveryTransfer({
      threadRef,
      taskId,
      file,
      mode,
      route: liveAtStart,
      signal: controller.signal,
      checkContext,
      commands,
      onProgress: (received) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setItems((current) => {
          const entry = current[key];
          if (entry?.phase !== "fetching" || entry.received === received) return current;
          return { ...current, [key]: { ...entry, received } };
        });
      },
    });

    if (activeTransferRef.current?.controller !== controller) return;
    activeTransferRef.current = null;
    if (mountedRef.current) setActiveKey(null);
    if (!mountedRef.current) return;

    if (outcome.status === "verified" && mode === "direct") {
      clearDeliveryRefusal(registry, refusalKey);
    }
    if (outcome.status === "aborted") {
      setItems((current) => {
        const entry = current[key];
        if (entry?.phase !== "fetching") return current;
        if (entry.previousVerified !== null) {
          return {
            ...current,
            [key]: {
              phase: "verified",
              artifact: entry.previousVerified.artifact,
              previewUrl: null,
              saveFailed: false,
              hostCopyKept: entry.previousVerified.hostCopyKept,
            },
          };
        }
        const next = { ...current };
        delete next[key];
        return next;
      });
      return;
    }

    if (outcome.status === "failed") {
      setItems((current) => ({ ...current, [key]: { phase: "failed", mode } }));
      return;
    }

    setItems((current) => ({
      ...current,
      [key]: {
        phase: "verified",
        artifact: outcome.artifact,
        previewUrl: null,
        saveFailed: false,
        hostCopyKept: mode === "host-copy",
      },
    }));
  };

  const togglePreview = (key: string, artifact: VerifiedWebDelivery) => {
    if (!canPreviewOrSave() || artifact.previewBlob === null) return;
    const existing = previewUrlsRef.current.get(key);
    if (existing !== undefined) {
      revokePreviewFor(key);
      setItems((current) => {
        const entry = current[key];
        if (entry?.phase !== "verified") return current;
        return { ...current, [key]: { ...entry, previewUrl: null } };
      });
      return;
    }
    const nextUrl = createObjectUrlSafely(artifact.previewBlob);
    if (nextUrl === null) return;
    previewUrlsRef.current.set(key, nextUrl);
    setItems((current) => {
      const entry = current[key];
      if (entry?.phase !== "verified") {
        revokePreviewFor(key);
        return current;
      }
      return { ...current, [key]: { ...entry, previewUrl: nextUrl } };
    });
  };

  const saveFile = (key: string, artifact: VerifiedWebDelivery, doc: Document) => {
    if (savingRef.current.has(key) || !canPreviewOrSave()) return;
    savingRef.current.add(key);
    const saved = triggerWebAttachmentDownload({
      blob: artifact.downloadBlob,
      fileName: artifact.safeName,
      doc,
      registerCleanup: registerDownloadCleanup,
    });
    savingRef.current.delete(key);
    setItems((current) => {
      const entry = current[key];
      if (entry?.phase !== "verified" || entry.saveFailed === !saved) return current;
      return { ...current, [key]: { ...entry, saveFailed: !saved } };
    });
  };

  const {
    hidePreviewLabel,
    checkingPairingLabel,
    deniedPermissionLabel,
    deniedCapabilityLabel,
    deniedMismatchLabel,
    directHintLabel,
    offlineHintLabel,
    unpairedHintLabel,
    retrieveViaAssistantLabel,
    keepHostCopyLabel,
    retrievingDirectLabel,
    retrievingAssistantLabel,
    savingHostCopyLabel,
    directFailedLabel,
    hostCopyRetainedLabel,
  } = wcopy;

  const deniedMessage =
    route.kind !== "denied"
      ? null
      : route.reason === "member-capability"
        ? deniedCapabilityLabel
        : route.reason === "machine-mismatch"
          ? deniedMismatchLabel
          : deniedPermissionLabel;

  const routeHint =
    route.kind === "direct"
      ? directHintLabel
      : route.kind === "relay-choice"
        ? route.reason === "member-offline"
          ? offlineHintLabel
          : unpairedHintLabel
        : null;

  const primaryLabel = route.kind === "relay-choice" ? retrieveViaAssistantLabel : wcopy.fetch;

  return (
    <section aria-label={wcopy.files}>
      <h3 className="mb-1 text-xs font-medium text-muted-foreground">
        {deliveries.length > 1 ? `${wcopy.files} · ${deliveries.length}` : wcopy.files}
      </h3>
      {route.kind === "resolving" && (
        <p role="status" className="mb-2 text-xs leading-relaxed text-muted-foreground">
          {checkingPairingLabel}
        </p>
      )}
      {deniedMessage !== null && (
        <p
          role="alert"
          className="mb-2 flex items-start gap-1.5 rounded-lg border border-destructive/30 bg-destructive/8 px-2.5 py-2 text-xs leading-relaxed text-destructive-foreground"
        >
          <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>{deniedMessage}</span>
        </p>
      )}
      {routeHint !== null && (
        <p className="mb-2 text-xs leading-relaxed text-muted-foreground">{routeHint}</p>
      )}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {deliveries.map((file) => {
          const key = deliveryKey(file);
          const rejected = refused.has(deliveryRefusalKey(threadRef, taskId, file.id));
          const state = items[key];
          const { primaryMode, canCopy } = deliveryFileActions(route, rejected);
          const safeName = safeDeliveryBasename(file.name);
          const isImage = isSafeWebInlineImageDelivery(file);
          const anotherInFlight = activeKey !== null && activeKey !== key;
          const actionsDisabled =
            route.kind === "denied" ||
            route.kind === "resolving" ||
            (rejected && route.kind !== "direct") ||
            anotherInFlight;
          const percent =
            state?.phase === "fetching"
              ? deliveryProgressPercent(state.received, file.sizeBytes)
              : 0;
          const fetchingLabel =
            state?.phase === "fetching"
              ? state.mode === "direct"
                ? retrievingDirectLabel
                : state.mode === "host-copy"
                  ? savingHostCopyLabel
                  : state.mode === "relay"
                    ? retrievingAssistantLabel
                    : wcopy.fetching
              : wcopy.fetching;

          return (
            <li key={key} className="min-w-0 rounded-xl border border-border/75 bg-muted/20 p-3">
              <div className="flex min-w-0 flex-col gap-2">
                <div className="flex min-w-0 items-start gap-2">
                  <span
                    aria-hidden
                    className="mt-0.5 flex size-4 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-4"
                  >
                    {isImage ? <ImageIcon /> : <FileTextIcon />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p dir="auto" className="text-sm/5 font-medium text-foreground wrap-anywhere">
                      {safeName}
                    </p>
                    <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
                      <span>{formatBytes(file.sizeBytes)}</span>
                      {state?.phase === "fetching" && (
                        <span aria-live="polite" className="text-info-foreground">
                          {fetchingLabel} · {formatBytes(state.received)} /{" "}
                          {formatBytes(file.sizeBytes)}
                        </span>
                      )}
                      {state?.phase === "verified" && (
                        <>
                          <span
                            aria-live="polite"
                            className="inline-flex items-center gap-1 font-medium text-success-foreground"
                          >
                            <CheckCircle2Icon aria-hidden className="size-3.5 shrink-0" />
                            <span>{wcopy.saved}</span>
                          </span>
                          <SharedTooltipTrigger
                            label={file.sha256}
                            render={
                              <span className="font-mono text-2xs text-muted-foreground/85" />
                            }
                          >
                            {wcopy.checksum} {shortChecksum(file.sha256)}
                          </SharedTooltipTrigger>
                        </>
                      )}
                    </div>
                    {state?.phase === "verified" && state.hostCopyKept && (
                      <p className="mt-1 inline-flex items-center gap-1 text-xs text-muted-foreground">
                        <ClockIcon aria-hidden className="size-3 shrink-0" />
                        <span>{hostCopyRetainedLabel}</span>
                      </p>
                    )}
                  </div>
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-1.5 *:max-w-full [&_button>span]:min-w-0 [&_button>span]:wrap-anywhere">
                  {route.kind === "denied" || route.kind === "resolving" ? (
                    <>
                      <Button
                        size="sm-multiline"
                        variant="outline"
                        disabled
                        aria-label={`${wcopy.fetch} · ${safeName}`}
                      >
                        <DownloadIcon aria-hidden />
                        <span>{wcopy.fetch}</span>
                      </Button>
                      <Button
                        size="sm-multiline"
                        variant="secondary"
                        disabled
                        aria-label={`${keepHostCopyLabel} · ${safeName}`}
                      >
                        <ClockIcon aria-hidden />
                        <span>{keepHostCopyLabel}</span>
                      </Button>
                    </>
                  ) : (
                    <>
                      {!state && primaryMode !== null && (
                        <Button
                          size="sm-multiline"
                          variant="outline"
                          disabled={actionsDisabled}
                          aria-label={`${primaryLabel} · ${safeName}`}
                          onClick={() => void startTransfer(file, primaryMode)}
                        >
                          {route.kind === "relay-choice" ? (
                            <CloudIcon aria-hidden />
                          ) : (
                            <DownloadIcon aria-hidden />
                          )}
                          <span>{primaryLabel}</span>
                        </Button>
                      )}
                      {!state && canCopy && (
                        <Button
                          size="sm-multiline"
                          variant="secondary"
                          disabled={actionsDisabled}
                          aria-label={`${keepHostCopyLabel} · ${safeName}`}
                          onClick={() => void startTransfer(file, "host-copy")}
                        >
                          <ClockIcon aria-hidden />
                          <span>{keepHostCopyLabel}</span>
                        </Button>
                      )}
                      {state?.phase === "fetching" && (
                        <Button
                          size="sm-multiline"
                          variant="ghost"
                          aria-label={`${wcopy.cancel} · ${safeName}`}
                          onClick={() => cancelTransfer(key)}
                        >
                          <XIcon aria-hidden />
                          <span>{wcopy.cancel}</span>
                        </Button>
                      )}
                      {state?.phase === "failed" && (
                        <>
                          {canStartDeliveryMode(route, state.mode) &&
                            (!rejected || state.mode === "direct") && (
                              <Button
                                size="sm-multiline"
                                variant="outline"
                                disabled={actionsDisabled}
                                aria-label={`${wcopy.retry} · ${safeName}`}
                                onClick={() => void startTransfer(file, state.mode)}
                              >
                                <RotateCwIcon aria-hidden />
                                <span>{wcopy.retry}</span>
                              </Button>
                            )}
                          {state.mode === "relay" && canCopy && (
                            <Button
                              size="sm-multiline"
                              variant="secondary"
                              disabled={actionsDisabled}
                              aria-label={`${keepHostCopyLabel} · ${safeName}`}
                              onClick={() => void startTransfer(file, "host-copy")}
                            >
                              <ClockIcon aria-hidden />
                              <span>{keepHostCopyLabel}</span>
                            </Button>
                          )}
                          {state.mode === "host-copy" && primaryMode !== null && (
                            <Button
                              size="sm-multiline"
                              variant="ghost"
                              disabled={actionsDisabled}
                              aria-label={`${primaryLabel} · ${safeName}`}
                              onClick={() => void startTransfer(file, primaryMode)}
                            >
                              <DownloadIcon aria-hidden />
                              <span>{primaryLabel}</span>
                            </Button>
                          )}
                        </>
                      )}
                      {state?.phase === "verified" && (
                        <>
                          {state.artifact.previewBlob !== null && (
                            <Button
                              size="sm-multiline"
                              variant="ghost"
                              aria-expanded={state.previewUrl !== null}
                              aria-label={`${state.previewUrl !== null ? hidePreviewLabel : wcopy.preview} · ${safeName}`}
                              onClick={() => togglePreview(key, state.artifact)}
                            >
                              <EyeIcon aria-hidden />
                              <span>
                                {state.previewUrl !== null ? hidePreviewLabel : wcopy.preview}
                              </span>
                            </Button>
                          )}
                          <Button
                            size="sm-multiline"
                            variant="outline"
                            aria-label={`${wcopy.saveFile} · ${safeName}`}
                            onClick={(event) =>
                              saveFile(key, state.artifact, event.currentTarget.ownerDocument)
                            }
                          >
                            <DownloadIcon aria-hidden />
                            <span>{wcopy.saveFile}</span>
                          </Button>
                          {canCopy && !state.hostCopyKept && (
                            <Button
                              size="sm-multiline"
                              variant="secondary"
                              disabled={actionsDisabled}
                              aria-label={`${keepHostCopyLabel} · ${safeName}`}
                              onClick={() => void startTransfer(file, "host-copy")}
                            >
                              <ClockIcon aria-hidden />
                              <span>{keepHostCopyLabel}</span>
                            </Button>
                          )}
                        </>
                      )}
                    </>
                  )}
                </div>
              </div>
              {state?.phase === "fetching" && (
                <div
                  role="progressbar"
                  aria-label={`${fetchingLabel} · ${safeName}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                  className="mt-2 h-1 w-full overflow-hidden rounded-full bg-muted"
                >
                  <div
                    className="h-full rounded-full bg-primary transition-[width] duration-150"
                    style={{ width: `${percent}%` }}
                  />
                </div>
              )}
              {(rejected ||
                state?.phase === "failed" ||
                (state?.phase === "verified" && state.saveFailed)) && (
                <p
                  role="alert"
                  className="mt-2 text-xs leading-relaxed text-destructive-foreground"
                >
                  {rejected || (state?.phase === "failed" && state.mode === "direct")
                    ? directFailedLabel
                    : wcopy.unavailable}
                </p>
              )}
              {state?.phase === "verified" && state.previewUrl !== null && (
                <div className="mt-2 overflow-hidden rounded-lg border border-border/70 bg-background/70 p-2">
                  <img
                    src={state.previewUrl}
                    alt={safeName}
                    decoding="async"
                    className="mx-auto max-h-64 max-w-full rounded object-contain"
                  />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function AssistantTaskFollowUp({
  followUp,
  onClose,
}: {
  readonly followUp: FollowUpWorkActions;
  readonly onClose?: () => void;
}) {
  const wcopy = pavraWorkCopy(useMessages());
  const openedRef = useRef(false);

  const openDraft = (draft: WorkDraft) => {
    if (openedRef.current) return;
    openedRef.current = true;
    onClose?.();
    followUp.openWork(draft);
  };

  return (
    <section aria-label={wcopy.work} className="border-t border-border/60 pt-3">
      <h3 className="mb-2 text-xs font-medium text-muted-foreground">{wcopy.work}</h3>
      <div className="flex min-w-0 flex-wrap items-center gap-2 *:max-w-full">
        <SharedTooltipTrigger
          label={wcopy.revise}
          render={
            <Button
              size="sm-multiline"
              variant="outline"
              onClick={() => openDraft(followUp.runOnce)}
            />
          }
        >
          <RotateCwIcon aria-hidden />
          <span>{wcopy.again}</span>
        </SharedTooltipTrigger>
        {followUp.recurring && (
          <Button
            size="sm-multiline"
            variant="secondary"
            onClick={() => openDraft(followUp.recurring!)}
          >
            <CalendarClockIcon aria-hidden />
            <span>{wcopy.startRoutine}</span>
          </Button>
        )}
      </div>
    </section>
  );
}
