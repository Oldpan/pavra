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
import { useMessages } from "gt-react-native";
import { useContext, useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { environmentCatalog } from "../../connection/catalog";
import {
  writeStreamedAttachmentFile,
  type AttachmentPreviewFile,
} from "../../lib/attachmentDownload";
import { cn } from "../../lib/cn";
import { environmentPresentations } from "../../state/presentation";
import { projectEnvironment } from "../../state/projects";
import { environmentSession } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAssistantSession } from "./AssistantActions";
import {
  deliveryKey,
  deliveryProgressPercent,
  executeMobileDeliveryTransfer,
  matchesAssistantThread,
  mobileDeliveryPreviewKind,
  safeDeliveryBasename,
  shortChecksum,
  type FollowUpWorkActions,
  type VerifiedMobileDelivery,
} from "./AssistantDeliveries.logic";

type DeliveryItemState =
  | {
      readonly phase: "fetching";
      readonly mode: DeliveryTransferMode;
      readonly received: number;
      readonly previousVerified: {
        readonly artifact: VerifiedMobileDelivery;
        readonly hostCopyKept: boolean;
      } | null;
    }
  | {
      readonly phase: "verified";
      readonly artifact: VerifiedMobileDelivery;
      readonly sharing: boolean;
      readonly shareFailed: boolean;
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

async function runFileShare(
  file: AttachmentPreviewFile,
  signal: AbortSignal,
): Promise<"ok" | "aborted" | "failed"> {
  try {
    await file.share(signal);
    return signal.aborted ? "aborted" : "ok";
  } catch {
    return signal.aborted ? "aborted" : "failed";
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
  const assistant = useAssistantSession();
  const session = assistant?.session ?? null;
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
  const scopeKey = deliveryContextScopeKey({
    threadRef,
    taskId,
    machineId,
    route,
  });

  return (
    <DeliveryListView
      key={scopeKey}
      threadRef={threadRef}
      taskId={taskId}
      machineId={machineId}
      routeAtom={routeAtom}
      deliveries={deliveries}
      route={route}
    />
  );
}

function DeliveryListView({
  threadRef,
  taskId,
  machineId,
  routeAtom,
  deliveries,
  route,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly taskId: string;
  readonly machineId: string | null;
  readonly routeAtom: ReturnType<typeof deliveryRouteAtom>;
  readonly deliveries: readonly PavraTaskDelivery[];
  readonly route: DeliveryRoute;
}) {
  const m = useMessages();
  const wcopy = pavraWorkCopy(m);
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

  const refused = useAtomValue(refusedDeliveriesAtom);
  const [items, setItems] = useState<Readonly<Record<string, DeliveryItemState>>>({});
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [activePreview, setActivePreview] = useState<FilePreviewSource | null>(null);
  const mountedRef = useRef(true);
  const activeTransferRef = useRef<{
    readonly key: string;
    readonly controller: AbortController;
  } | null>(null);
  const shareControllersRef = useRef(new Map<string, AbortController>());
  const sharingRef = useRef(new Set<string>());
  const verifiedFilesRef = useRef(new Map<string, AttachmentPreviewFile>());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Abort transfers and dispose cached delivery files on unmount, chat/environment switch, or denial.
  useEffect(() => {
    mountedRef.current = true;
    const shareControllers = shareControllersRef.current;
    const sharing = sharingRef.current;
    const verifiedFiles = verifiedFilesRef.current;
    return () => {
      mountedRef.current = false;
      activeTransferRef.current?.controller.abort();
      activeTransferRef.current = null;
      for (const controller of shareControllers.values()) {
        controller.abort();
      }
      shareControllers.clear();
      sharing.clear();
      for (const file of verifiedFiles.values()) {
        file.dispose();
      }
      verifiedFiles.clear();
    };
  }, []);

  const readLiveRoute = () => registry.get(routeAtom);

  const canPreviewOrShare = () => {
    if (!mountedRef.current) return false;
    const live = readLiveRoute();
    return live.kind !== "denied" && live.kind !== "resolving";
  };

  const disposeVerifiedFor = (key: string) => {
    const existing = verifiedFilesRef.current.get(key);
    if (existing !== undefined) {
      verifiedFilesRef.current.delete(key);
      existing.dispose();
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
            sharing: false,
            shareFailed: false,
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

    setActivePreview(null);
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

    const outcome = await executeMobileDeliveryTransfer({
      threadRef,
      taskId,
      file,
      mode,
      route: liveAtStart,
      signal: controller.signal,
      checkContext,
      commands: createRpcCommands({
        registry,
        threadRef,
        authorize: authorizeDelivery,
        readMember: readMemberDelivery,
        fetchDelivery,
      }),
      streamToTempFile: writeStreamedAttachmentFile,
      onProgress: (received) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setItems((current) => {
          const entry = current[key];
          if (entry?.phase !== "fetching" || entry.received === received) return current;
          return { ...current, [key]: { ...entry, received } };
        });
      },
    });

    if (activeTransferRef.current?.controller !== controller) {
      if (outcome.status === "verified") outcome.artifact.file.dispose();
      return;
    }
    activeTransferRef.current = null;
    if (mountedRef.current) setActiveKey(null);

    if (!mountedRef.current) {
      if (outcome.status === "verified") {
        outcome.artifact.file.dispose();
      }
      return;
    }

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
              sharing: false,
              shareFailed: false,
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
      disposeVerifiedFor(key);
      setItems((current) => ({ ...current, [key]: { phase: "failed", mode } }));
      return;
    }

    disposeVerifiedFor(key);
    verifiedFilesRef.current.set(key, outcome.artifact.file);
    setItems((current) => ({
      ...current,
      [key]: {
        phase: "verified",
        artifact: outcome.artifact,
        sharing: false,
        shareFailed: false,
        hostCopyKept: mode === "host-copy",
      },
    }));
  };

  const openPreview = (artifact: VerifiedMobileDelivery) => {
    if (!canPreviewOrShare() || artifact.previewKind === null) return;
    setActivePreview({
      kind: artifact.previewKind,
      uri: artifact.file.uri,
      name: artifact.safeName,
      mimeType: artifact.mimeType,
      actionsSource: {
        uri: artifact.file.uri,
        name: artifact.safeName,
        mimeType: artifact.mimeType,
      },
    });
  };

  const shareFile = async (key: string, artifact: VerifiedMobileDelivery) => {
    if (sharingRef.current.has(key) || !canPreviewOrShare()) return;
    const controller = new AbortController();
    sharingRef.current.add(key);
    shareControllersRef.current.set(key, controller);
    setItems((current) => {
      const entry = current[key];
      if (entry?.phase !== "verified") return current;
      return { ...current, [key]: { ...entry, sharing: true, shareFailed: false } };
    });

    const outcome = await runFileShare(artifact.file, controller.signal);

    if (shareControllersRef.current.get(key) === controller) {
      shareControllersRef.current.delete(key);
    }
    sharingRef.current.delete(key);
    if (!mountedRef.current) return;

    setItems((current) => {
      const entry = current[key];
      if (entry?.phase !== "verified") return current;
      return {
        ...current,
        [key]: {
          ...entry,
          sharing: false,
          shareFailed: outcome === "failed",
        },
      };
    });
  };

  const {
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
  const title = deliveries.length > 1 ? `${wcopy.files} · ${deliveries.length}` : wcopy.files;

  return (
    <>
      <ListSection title={title}>
        <View className="px-4 py-3">
          {route.kind === "resolving" ? (
            <Text
              accessibilityLiveRegion="polite"
              textRole="footnote"
              className="mb-2 leading-relaxed text-foreground-muted"
            >
              {checkingPairingLabel}
            </Text>
          ) : null}
          {deniedMessage !== null ? (
            <View className="mb-2 flex-row items-start gap-2 rounded-xl bg-danger px-3 py-2.5">
              <View className="pt-0.5">
                <SymbolView
                  name="exclamationmark.triangle"
                  size={15}
                  tintColorClassName="accent-danger-foreground"
                />
              </View>
              <Text
                accessibilityRole="alert"
                textRole="footnote"
                className="min-w-0 flex-1 leading-relaxed text-danger-foreground"
              >
                {deniedMessage}
              </Text>
            </View>
          ) : null}
          {routeHint !== null ? (
            <Text textRole="footnote" className="mb-2 leading-relaxed text-foreground-muted">
              {routeHint}
            </Text>
          ) : null}
          {deliveries.map((file, index) => {
            const key = deliveryKey(file);
            const rejected = refused.has(deliveryRefusalKey(threadRef, taskId, file.id));
            const state = items[key];
            const { primaryMode, canCopy } = deliveryFileActions(route, rejected);
            const safeName = safeDeliveryBasename(file.name);
            const previewKind = mobileDeliveryPreviewKind(file);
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
              <View
                key={key}
                className={cn(
                  "gap-2.5 py-3",
                  index > 0 && "border-t border-border-subtle",
                  index === deliveries.length - 1 && "pb-1",
                )}
              >
                <View className="flex-row items-start gap-2.5">
                  <View className="pt-0.5">
                    <SymbolView
                      name={previewKind === "image" ? "photo" : "doc.text"}
                      size={18}
                      tintColorClassName="accent-foreground-secondary"
                    />
                  </View>
                  <View className="min-w-0 flex-1 gap-1">
                    <Text className="font-t3-medium text-sm leading-snug text-foreground">
                      {safeName}
                    </Text>
                    <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
                      <Text textRole="footnote" className="text-foreground-muted tabular-nums">
                        {formatBytes(file.sizeBytes)}
                      </Text>
                      {state?.phase === "fetching" ? (
                        <Text
                          accessibilityLiveRegion="polite"
                          textRole="footnote"
                          className="text-adaptive-sky-600-400 tabular-nums"
                        >
                          {fetchingLabel} · {formatBytes(state.received)} /{" "}
                          {formatBytes(file.sizeBytes)}
                        </Text>
                      ) : null}
                      {state?.phase === "verified" ? (
                        <>
                          <View className="flex-row items-center gap-1">
                            <SymbolView
                              name="checkmark.circle"
                              size={13}
                              tintColorClassName="accent-adaptive-emerald-600-400"
                            />
                            <Text
                              accessibilityLiveRegion="polite"
                              textRole="footnote"
                              className="font-t3-medium text-adaptive-emerald-600-400"
                            >
                              {wcopy.saved}
                            </Text>
                          </View>
                          <Text textRole="footnote" className="text-foreground-muted tabular-nums">
                            {wcopy.checksum} {shortChecksum(file.sha256)}
                          </Text>
                        </>
                      ) : null}
                    </View>
                    {state?.phase === "verified" && state.hostCopyKept ? (
                      <View className="flex-row items-center gap-1">
                        <SymbolView
                          name="clock"
                          size={12}
                          tintColorClassName="accent-foreground-muted"
                        />
                        <Text textRole="footnote" className="text-foreground-muted">
                          {hostCopyRetainedLabel}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                </View>

                {state?.phase === "fetching" ? (
                  <View
                    accessibilityRole="progressbar"
                    accessibilityLabel={`${fetchingLabel}, ${safeName}`}
                    accessibilityValue={{ min: 0, max: 100, now: percent }}
                    className="h-1.5 w-full overflow-hidden rounded-full bg-subtle"
                  >
                    <View
                      className="h-full rounded-full bg-primary"
                      style={{ width: `${percent}%` }}
                    />
                  </View>
                ) : null}

                {rejected ||
                state?.phase === "failed" ||
                (state?.phase === "verified" && state.shareFailed) ? (
                  <Text
                    accessibilityRole="alert"
                    textRole="footnote"
                    className="leading-relaxed text-danger-foreground"
                  >
                    {rejected || (state?.phase === "failed" && state.mode === "direct")
                      ? directFailedLabel
                      : wcopy.unavailable}
                  </Text>
                ) : null}

                <View className="flex-row flex-wrap items-center gap-2">
                  {route.kind === "denied" || route.kind === "resolving" ? (
                    <>
                      <Button
                        size="compact"
                        tone="secondary"
                        icon="tray.and.arrow.down"
                        label={wcopy.fetch}
                        accessibilityLabel={`${wcopy.fetch}, ${safeName}`}
                        disabled
                        onPress={() => {}}
                      />
                      <Button
                        size="compact"
                        tone="secondary"
                        icon="clock"
                        label={keepHostCopyLabel}
                        accessibilityLabel={`${keepHostCopyLabel}, ${safeName}`}
                        disabled
                        onPress={() => {}}
                      />
                    </>
                  ) : (
                    <>
                      {!state && primaryMode !== null ? (
                        <Button
                          size="compact"
                          tone="secondary"
                          icon={route.kind === "relay-choice" ? "cloud" : "tray.and.arrow.down"}
                          label={primaryLabel}
                          accessibilityLabel={`${primaryLabel}, ${safeName}`}
                          disabled={actionsDisabled}
                          onPress={() => void startTransfer(file, primaryMode)}
                        />
                      ) : null}
                      {!state && canCopy ? (
                        <Button
                          size="compact"
                          tone="secondary"
                          icon="clock"
                          label={keepHostCopyLabel}
                          accessibilityLabel={`${keepHostCopyLabel}, ${safeName}`}
                          disabled={actionsDisabled}
                          onPress={() => void startTransfer(file, "host-copy")}
                        />
                      ) : null}
                      {state?.phase === "fetching" ? (
                        <Button
                          size="compact"
                          tone="text"
                          icon="xmark"
                          label={wcopy.cancel}
                          accessibilityLabel={`${wcopy.cancel}, ${safeName}`}
                          onPress={() => cancelTransfer(key)}
                        />
                      ) : null}
                      {state?.phase === "failed" ? (
                        <>
                          {canStartDeliveryMode(route, state.mode) &&
                          (!rejected || state.mode === "direct") ? (
                            <Button
                              size="compact"
                              tone="secondary"
                              icon="arrow.clockwise"
                              label={wcopy.retry}
                              accessibilityLabel={`${wcopy.retry}, ${safeName}`}
                              disabled={actionsDisabled}
                              onPress={() => void startTransfer(file, state.mode)}
                            />
                          ) : null}
                          {state.mode === "relay" && canCopy ? (
                            <Button
                              size="compact"
                              tone="secondary"
                              icon="clock"
                              label={keepHostCopyLabel}
                              accessibilityLabel={`${keepHostCopyLabel}, ${safeName}`}
                              disabled={actionsDisabled}
                              onPress={() => void startTransfer(file, "host-copy")}
                            />
                          ) : null}
                          {state.mode === "host-copy" && primaryMode !== null ? (
                            <Button
                              size="compact"
                              tone="text"
                              icon="tray.and.arrow.down"
                              label={primaryLabel}
                              accessibilityLabel={`${primaryLabel}, ${safeName}`}
                              disabled={actionsDisabled}
                              onPress={() => void startTransfer(file, primaryMode)}
                            />
                          ) : null}
                        </>
                      ) : null}
                      {state?.phase === "verified" ? (
                        <>
                          {state.artifact.previewKind !== null ? (
                            <Button
                              size="compact"
                              tone="text"
                              icon="eye"
                              label={wcopy.preview}
                              accessibilityLabel={`${wcopy.preview}, ${safeName}`}
                              onPress={() => openPreview(state.artifact)}
                            />
                          ) : null}
                          <Button
                            size="compact"
                            tone="secondary"
                            icon="square.and.arrow.up"
                            label={wcopy.saveFile}
                            accessibilityLabel={`${wcopy.saveFile}, ${safeName}`}
                            loading={state.sharing}
                            onPress={() => void shareFile(key, state.artifact)}
                          />
                          {canCopy && !state.hostCopyKept ? (
                            <Button
                              size="compact"
                              tone="secondary"
                              icon="clock"
                              label={keepHostCopyLabel}
                              accessibilityLabel={`${keepHostCopyLabel}, ${safeName}`}
                              disabled={actionsDisabled}
                              onPress={() => void startTransfer(file, "host-copy")}
                            />
                          ) : null}
                        </>
                      ) : null}
                    </>
                  )}
                </View>
              </View>
            );
          })}
        </View>
      </ListSection>
      <FilePreviewModal source={activePreview} onRequestClose={() => setActivePreview(null)} />
    </>
  );
}

export function AssistantTaskFollowUp({
  followUp,
  onClose,
}: {
  readonly followUp: FollowUpWorkActions;
  readonly onClose: () => void;
}) {
  const wcopy = pavraWorkCopy(useMessages());
  const openedRef = useRef(false);

  const openDraft = (draft: WorkDraft) => {
    if (openedRef.current) return;
    openedRef.current = true;
    onClose();
    followUp.openWork(draft);
  };

  return (
    <ListSection title={wcopy.work}>
      <ListRow
        icon="arrow.clockwise"
        label={wcopy.again}
        description={wcopy.revise}
        onPress={() => openDraft(followUp.runOnce)}
      />
      {followUp.recurring ? (
        <ListRow
          icon="calendar.badge.clock"
          label={wcopy.startRoutine}
          onPress={() => openDraft(followUp.recurring!)}
        />
      ) : null}
    </ListSection>
  );
}
