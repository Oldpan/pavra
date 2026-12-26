import { RegistryContext } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  familyAdminErrorCode,
  type FamilyCoordinatorHost,
} from "@t3tools/client-runtime/pavra/familyHosts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { PavraFamilyMember } from "@t3tools/contracts/pavraFamily";
import type {
  PavraFamilyGatewayAdminInput,
  PavraFamilyGatewayAdminResult,
  PavraFamilyGatewayChannelAdmin,
  PavraFamilyGatewayModel,
} from "@t3tools/contracts/pavraFamilyGateway";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { KeyRoundIcon, PencilIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { useContext, useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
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
import { Label } from "~/components/ui/label";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { textDirection } from "~/textDirection";
import { runPavraFamilyGatewayAdmin } from "./familyClient";
import { familyErrorMessage } from "./familyCopy";
import { FamilyConfirmAlertDialog } from "./FamilySharedUi";

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const MODEL_ID_PATTERN = /^[A-Za-z0-9._:@/-]+$/;

function isValidLoopbackProxyUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "http:") return false;
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return false;
  }
  if (url.pathname !== "" && url.pathname !== "/") return false;
  const host = url.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "[::1]" && host !== "::1") return false;
  if (url.port === "") return false;
  const port = Number(url.port);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

interface ChannelFormDraft {
  readonly id?: string | undefined;
  readonly hasExistingKey: boolean;
  readonly name: string;
  readonly upstreamBaseUrl: string;
  readonly allowLoopbackUpstream: boolean;
  readonly proxyUrl: string;
  readonly apiKey: string;
  readonly models: ReadonlyArray<PavraFamilyGatewayModel>;
  readonly defaultModel: string;
  readonly memberScope: "all" | "selected";
  readonly selectedMemberIds: ReadonlyArray<string>;
  readonly rpmLimit: string;
  readonly dailyRequestLimit: string;
  readonly enabled: boolean;
}

function createInitialDraft(channel: PavraFamilyGatewayChannelAdmin | null): ChannelFormDraft {
  if (channel === null) {
    return {
      hasExistingKey: false,
      name: "",
      upstreamBaseUrl: DEFAULT_OPENAI_BASE_URL,
      allowLoopbackUpstream: false,
      proxyUrl: "",
      apiKey: "",
      models: [{ id: "gpt-5.4" }],
      defaultModel: "gpt-5.4",
      memberScope: "all",
      selectedMemberIds: [],
      rpmLimit: "30",
      dailyRequestLimit: "500",
      enabled: true,
    };
  }
  return {
    id: channel.id,
    hasExistingKey: channel.hasApiKey,
    name: channel.name,
    upstreamBaseUrl: channel.upstreamBaseUrl,
    allowLoopbackUpstream: channel.allowLoopbackUpstream,
    proxyUrl: channel.proxyUrl ?? "",
    apiKey: "",
    models: channel.models.map((model) => ({
      id: model.id,
      ...(model.displayName !== undefined ? { displayName: model.displayName } : {}),
    })),
    defaultModel: channel.defaultModel,
    memberScope: channel.allowedMemberIds === "all" ? "all" : "selected",
    selectedMemberIds: channel.allowedMemberIds === "all" ? [] : [...channel.allowedMemberIds],
    rpmLimit: String(channel.rpmLimit),
    dailyRequestLimit: String(channel.dailyRequestLimit),
    enabled: channel.enabled,
  };
}

export function FamilyGatewayAdminSection({
  coordinator,
  members,
}: {
  readonly coordinator: FamilyCoordinatorHost;
  readonly members: readonly PavraFamilyMember[];
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);

  const [data, setData] = useState<PavraFamilyGatewayAdminResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [editorTarget, setEditorTarget] = useState<
    | { readonly mode: "create" }
    | { readonly mode: "edit"; readonly channel: PavraFamilyGatewayChannelAdmin }
    | null
  >(null);
  const [deleteTarget, setDeleteTarget] = useState<PavraFamilyGatewayChannelAdmin | null>(null);

  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const requestAbortRef = useRef<AbortController | null>(null);

  const formatError = (error: unknown): string => {
    const code = familyAdminErrorCode(error);
    if (code !== null) return familyErrorMessage(code, m);
    if (error instanceof Error) return thrownErrorMessage(error, m) ?? error.message;
    return gt`Could not reach the family gateway service.`;
  };

  const loadChannels = async (isManualRefresh: boolean) => {
    if (busyRef.current) return;
    requestAbortRef.current?.abort();
    const controller = new AbortController();
    requestAbortRef.current = controller;
    if (isManualRefresh) {
      setBusyAction("refresh");
    } else {
      setLoading(true);
    }
    setErrorMessage(null);

    const result = await runPavraFamilyGatewayAdmin(
      registry,
      coordinator.environmentId,
      { action: "list" },
      controller.signal,
    );
    if (!mountedRef.current || requestAbortRef.current !== controller) return;
    requestAbortRef.current = null;
    setLoading(false);
    setBusyAction(null);

    if (result._tag === "Success") {
      setData(result.value);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      setErrorMessage(formatError(squashAtomCommandFailure(result)));
    }
  };

  const onInitialError = useEffectEvent((error: unknown) => {
    setErrorMessage(formatError(error));
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads the selected coordinator's gateway channel list over RPC and aborts in-flight requests on unmount or coordinator switch.
  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    requestAbortRef.current?.abort();
    requestAbortRef.current = controller;

    void runPavraFamilyGatewayAdmin(
      registry,
      coordinator.environmentId,
      { action: "list" },
      controller.signal,
    ).then((result) => {
      if (!mountedRef.current || requestAbortRef.current !== controller) return;
      requestAbortRef.current = null;
      setLoading(false);
      setBusyAction(null);
      if (result._tag === "Success") {
        setData(result.value);
        setErrorMessage(null);
        return;
      }
      if (!isAtomCommandInterrupted(result)) {
        onInitialError(squashAtomCommandFailure(result));
      }
    });

    return () => {
      mountedRef.current = false;
      controller.abort();
      if (requestAbortRef.current === controller) {
        requestAbortRef.current = null;
      }
    };
  }, [registry, coordinator.environmentId]);

  const runMutation = async (
    actionKey: string,
    input: PavraFamilyGatewayAdminInput,
    successToast: string,
  ): Promise<string | null> => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusyAction(actionKey);
    setErrorMessage(null);

    const result = await runPavraFamilyGatewayAdmin(registry, coordinator.environmentId, input);
    busyRef.current = false;
    if (!mountedRef.current) return null;
    setBusyAction(null);

    if (result._tag === "Success") {
      setData(result.value);
      toastManager.add({ type: "success", title: successToast });
      return null;
    }
    if (!isAtomCommandInterrupted(result)) {
      const message = formatError(squashAtomCommandFailure(result));
      setErrorMessage(message);
      return message;
    }
    return null;
  };

  const channels = data?.channels ?? [];
  const usage = data?.usage ?? [];
  const memberNameById = new Map(members.map((member) => [member.id, member.name]));
  const busy = busyAction !== null;

  const usageByChannelId = new Map<
    string,
    { readonly today: number; readonly total: number; readonly rows: number }
  >();
  for (const row of usage) {
    const existing = usageByChannelId.get(row.channelId);
    usageByChannelId.set(row.channelId, {
      today: (existing?.today ?? 0) + row.requestsToday,
      total: (existing?.total ?? 0) + row.requestsTotal,
      rows: (existing?.rows ?? 0) + 1,
    });
  }

  return (
    <section className="grid gap-3 border-t border-border/70 pt-4">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <h3 className="text-sm font-semibold text-foreground">
            <T>Shared model channels</T>
          </h3>
          <p className="text-xs leading-relaxed text-muted-foreground">
            <T>
              Share OpenAI Responses API channels with approved family members. API keys stay on the
              coordinator and are never shared with family devices.
            </T>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy || loading}
            aria-busy={busyAction === "refresh"}
            onClick={() => void loadChannels(true)}
          >
            <RefreshIcon refreshing={busyAction === "refresh"} size="md" />
            <T>Refresh</T>
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy || loading}
            onClick={() => setEditorTarget({ mode: "create" })}
          >
            <PlusIcon aria-hidden />
            <T>Add channel</T>
          </Button>
        </div>
      </div>

      {errorMessage ? (
        <Alert variant="error">
          <AlertTitle>
            <T>Shared model gateway error</T>
          </AlertTitle>
          <AlertDescription>{errorMessage}</AlertDescription>
          <AlertAction>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void loadChannels(true)}
            >
              <T>Retry</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      {loading && data === null ? (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl border border-border/70 px-4 py-5 text-sm text-muted-foreground"
        >
          <Spinner className="size-4" />
          <T>Loading shared model channels…</T>
        </div>
      ) : null}

      {data !== null && channels.length === 0 ? (
        <p className="rounded-xl border border-border/70 bg-muted/15 px-4 py-4 text-sm text-muted-foreground">
          <T>
            No shared model channels configured yet. Add an OpenAI API channel to let family members
            run Codex CLI with zero local key setup.
          </T>
        </p>
      ) : null}

      {data !== null && channels.length > 0 ? (
        <div className="grid gap-3">
          {channels.map((channel) => {
            const totals = usageByChannelId.get(channel.id);
            const todayCount = totals?.today ?? 0;
            const totalCount = totals?.total ?? 0;
            const memberSummary =
              channel.allowedMemberIds === "all"
                ? gt`All family members`
                : channel.allowedMemberIds.length === 0
                  ? gt`No members selected`
                  : channel.allowedMemberIds
                      .map((id) => memberNameById.get(id) ?? id.slice(0, 8))
                      .join(", ");

            return (
              <div
                key={channel.id}
                className="grid gap-3 rounded-xl border border-border/80 bg-card/40 p-4"
              >
                <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span
                        className="truncate text-sm font-medium text-foreground"
                        dir={textDirection(channel.name)}
                      >
                        {channel.name}
                      </span>
                      <Badge size="sm" variant={channel.enabled ? "success" : "secondary"}>
                        {channel.enabled ? gt`Enabled` : gt`Paused`}
                      </Badge>
                      {channel.hasApiKey && channel.apiKeyHint ? (
                        <Badge size="sm" variant="outline">
                          <KeyRoundIcon aria-hidden />
                          <span className="font-mono">{channel.apiKeyHint}</span>
                        </Badge>
                      ) : channel.allowLoopbackUpstream ? (
                        <Badge size="sm" variant="outline">
                          <T>Local loopback</T>
                        </Badge>
                      ) : null}
                      {channel.proxyUrl ? (
                        <Badge size="sm" variant="outline">
                          <span className="font-mono">
                            <T>
                              Proxy: <Var>{channel.proxyUrl}</Var>
                            </T>
                          </span>
                        </Badge>
                      ) : null}
                    </div>
                    <p className="truncate font-mono text-2xs text-muted-foreground">
                      {channel.upstreamBaseUrl}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <Switch
                      checked={channel.enabled}
                      disabled={busy}
                      aria-label={gt`Enable channel ${{ name: channel.name }}`}
                      onCheckedChange={(checked) => {
                        void runMutation(
                          `toggle:${channel.id}`,
                          {
                            action: "setEnabled",
                            channelId: channel.id,
                            enabled: Boolean(checked),
                          },
                          checked ? gt`Channel enabled` : gt`Channel paused`,
                        );
                      }}
                    />
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => setEditorTarget({ mode: "edit", channel })}
                    >
                      <PencilIcon aria-hidden />
                      <T>Edit</T>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="destructive-outline"
                      disabled={busy}
                      onClick={() => setDeleteTarget(channel)}
                    >
                      <Trash2Icon aria-hidden />
                      <T>Delete</T>
                    </Button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {channel.models.map((model) => (
                    <Badge
                      key={model.id}
                      size="sm"
                      variant={model.id === channel.defaultModel ? "info" : "secondary"}
                    >
                      <span className="font-mono">{model.id}</span>
                      {model.id === channel.defaultModel ? <span>· {gt`Default`}</span> : null}
                    </Badge>
                  ))}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span>
                      <T>
                        Access: <Var>{memberSummary}</Var>
                      </T>
                    </span>
                    <span>
                      <T>
                        Limits: <Var>{channel.rpmLimit}</Var>/min ·{" "}
                        <Var>{channel.dailyRequestLimit}</Var>/day
                      </T>
                    </span>
                  </div>
                  <div className="flex items-center gap-3 tabular-nums">
                    <span>
                      <T>
                        Today: <Var>{todayCount}</Var>
                      </T>
                    </span>
                    <span>
                      <T>
                        Total: <Var>{totalCount}</Var>
                      </T>
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {editorTarget !== null ? (
        <FamilyGatewayChannelDialog
          key={editorTarget.mode === "edit" ? editorTarget.channel.id : "create"}
          channel={editorTarget.mode === "edit" ? editorTarget.channel : null}
          members={members}
          busy={busyAction === "upsert"}
          onClose={() => {
            if (busyAction !== "upsert") setEditorTarget(null);
          }}
          onSubmit={async (input) => {
            const error = await runMutation(
              "upsert",
              input,
              editorTarget.mode === "edit"
                ? gt`Shared model channel updated`
                : gt`Shared model channel added`,
            );
            if (error === null) {
              setEditorTarget(null);
            }
            return error;
          }}
        />
      ) : null}

      {deleteTarget !== null ? (
        <FamilyConfirmAlertDialog
          open
          title={gt`Delete ${{ channel: deleteTarget.name }}?`}
          description={gt`Family members will immediately lose access to models shared through this channel.`}
          confirmLabel={gt`Delete channel`}
          busy={busyAction === `delete:${deleteTarget.id}`}
          onConfirm={() => {
            const targetId = deleteTarget.id;
            void runMutation(
              `delete:${targetId}`,
              { action: "delete", channelId: targetId },
              gt`Shared model channel deleted`,
            ).then((error) => {
              if (error === null) setDeleteTarget(null);
            });
          }}
          onOpenChange={(open) => {
            if (!open) setDeleteTarget(null);
          }}
        />
      ) : null}
    </section>
  );
}

function FamilyGatewayChannelDialog({
  channel,
  members,
  busy,
  onClose,
  onSubmit,
}: {
  readonly channel: PavraFamilyGatewayChannelAdmin | null;
  readonly members: readonly PavraFamilyMember[];
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (
    input: Extract<PavraFamilyGatewayAdminInput, { readonly action: "upsert" }>,
  ) => Promise<string | null>;
}) {
  const gt = useGT();
  const baseId = useId();
  const [draft, setDraft] = useState<ChannelFormDraft>(() => createInitialDraft(channel));
  const [newModelId, setNewModelId] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const handleAddModel = () => {
    const trimmed = newModelId.trim();
    if (!trimmed) return;
    if (trimmed.length > 128 || !MODEL_ID_PATTERN.test(trimmed)) {
      setFormError(gt`Model IDs may contain only letters, numbers, and . _ : @ / - characters.`);
      return;
    }
    if (draft.models.some((model) => model.id === trimmed)) {
      setFormError(gt`That model is already in this channel.`);
      return;
    }
    if (draft.models.length >= 50) {
      setFormError(gt`A channel can include at most 50 models.`);
      return;
    }
    const nextModels = [...draft.models, { id: trimmed }];
    setDraft({
      ...draft,
      models: nextModels,
      defaultModel: draft.defaultModel || trimmed,
    });
    setNewModelId("");
    setFormError(null);
  };

  const handleRemoveModel = (modelId: string) => {
    const nextModels = draft.models.filter((model) => model.id !== modelId);
    setDraft({
      ...draft,
      models: nextModels,
      defaultModel: draft.defaultModel === modelId ? (nextModels[0]?.id ?? "") : draft.defaultModel,
    });
  };

  const toggleMember = (memberId: string, checked: boolean) => {
    const next = checked
      ? Array.from(new Set([...draft.selectedMemberIds, memberId]))
      : draft.selectedMemberIds.filter((id) => id !== memberId);
    setDraft({ ...draft, selectedMemberIds: next });
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const trimmedName = draft.name.trim();
    const trimmedUrl = draft.upstreamBaseUrl.trim();
    const trimmedProxyUrl = draft.proxyUrl.trim();
    const trimmedKey = draft.apiKey.trim();
    const rpm = Number(draft.rpmLimit);
    const daily = Number(draft.dailyRequestLimit);

    if (trimmedName.length === 0 || trimmedName.length > 64) {
      setFormError(gt`Enter a channel name between 1 and 64 characters.`);
      return;
    }
    if (trimmedUrl.length === 0) {
      setFormError(gt`Enter an OpenAI API base URL.`);
      return;
    }
    if (trimmedProxyUrl.length > 0 && !isValidLoopbackProxyUrl(trimmedProxyUrl)) {
      setFormError(gt`Enter a local HTTP proxy URL with port, such as http://127.0.0.1:7893.`);
      return;
    }
    if (!draft.allowLoopbackUpstream && !draft.hasExistingKey && trimmedKey.length === 0) {
      setFormError(
        draft.id !== undefined
          ? gt`An API key is required when switching away from a local loopback upstream.`
          : gt`Enter an API key for this channel.`,
      );
      return;
    }
    if (draft.models.length === 0) {
      setFormError(gt`Add at least one allowed model.`);
      return;
    }
    if (draft.memberScope === "selected" && draft.selectedMemberIds.length === 0) {
      setFormError(gt`Select at least one family member, or choose All family members.`);
      return;
    }
    const defaultModel = draft.models.some((model) => model.id === draft.defaultModel)
      ? draft.defaultModel
      : draft.models[0]!.id;
    if (!Number.isInteger(rpm) || rpm < 1 || rpm > 600) {
      setFormError(gt`Requests per minute must be an integer between 1 and 600.`);
      return;
    }
    if (!Number.isInteger(daily) || daily < 1 || daily > 100_000) {
      setFormError(gt`Daily request limit must be an integer between 1 and 100,000.`);
      return;
    }

    setFormError(null);
    const error = await onSubmit({
      action: "upsert",
      ...(draft.id !== undefined ? { id: draft.id } : {}),
      name: trimmedName,
      protocol: "openai-responses",
      upstreamBaseUrl: trimmedUrl,
      allowLoopbackUpstream: draft.allowLoopbackUpstream,
      proxyUrl: trimmedProxyUrl.length > 0 ? trimmedProxyUrl : null,
      ...(trimmedKey.length > 0 ? { apiKey: trimmedKey } : {}),
      models: draft.models,
      defaultModel,
      allowedMemberIds: draft.memberScope === "all" ? "all" : draft.selectedMemberIds,
      rpmLimit: rpm,
      dailyRequestLimit: daily,
      enabled: draft.enabled,
    });
    if (error !== null) {
      setFormError(error);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex min-h-0 flex-1 flex-col"
        >
          <DialogHeader>
            <DialogTitle>
              {channel === null ? (
                <T>Add shared model channel</T>
              ) : (
                <T>Edit shared model channel</T>
              )}
            </DialogTitle>
            <DialogDescription>
              <T>
                Configure an OpenAI Responses API upstream for Codex CLI. The API key is stored only
                on this coordinator.
              </T>
            </DialogDescription>
          </DialogHeader>

          <DialogPanel>
            <div className="grid gap-4">
              {formError ? (
                <Alert variant="error">
                  <AlertDescription>{formError}</AlertDescription>
                </Alert>
              ) : null}

              <div className="grid gap-1.5">
                <Label htmlFor={`${baseId}-name`}>
                  <T>Channel name</T>
                </Label>
                <Input
                  id={`${baseId}-name`}
                  size="sm"
                  maxLength={64}
                  value={draft.name}
                  placeholder={gt`Family OpenAI`}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                />
              </div>

              <div className="grid gap-1.5">
                <Label htmlFor={`${baseId}-url`}>
                  <T>OpenAI base URL</T>
                </Label>
                <Input
                  id={`${baseId}-url`}
                  size="sm"
                  value={draft.upstreamBaseUrl}
                  placeholder={DEFAULT_OPENAI_BASE_URL}
                  spellCheck={false}
                  onChange={(event) => setDraft({ ...draft, upstreamBaseUrl: event.target.value })}
                />
                <label className="flex cursor-pointer items-center gap-2 pt-1 text-xs text-muted-foreground">
                  <Checkbox
                    checked={draft.allowLoopbackUpstream}
                    onCheckedChange={(checked) =>
                      setDraft({ ...draft, allowLoopbackUpstream: Boolean(checked) })
                    }
                  />
                  <span>
                    <T>Allow local loopback upstream (http://127.0.0.1 or http://[::1])</T>
                  </span>
                </label>
              </div>

              <div className="grid gap-1.5">
                <Label htmlFor={`${baseId}-proxy`}>
                  <T>Local HTTP proxy (optional)</T>
                </Label>
                <Input
                  id={`${baseId}-proxy`}
                  size="sm"
                  maxLength={256}
                  value={draft.proxyUrl}
                  placeholder="http://127.0.0.1:7893"
                  spellCheck={false}
                  onChange={(event) => setDraft({ ...draft, proxyUrl: event.target.value })}
                />
                <p className="text-2xs leading-relaxed text-muted-foreground">
                  <T>
                    Optional local proxy on the coordinator for model requests
                    (http://127.0.0.1:&lt;port&gt; or http://[::1]:&lt;port&gt;). Leave blank to use
                    the coordinator default.
                  </T>
                </p>
              </div>

              <div className="grid gap-1.5">
                <Label htmlFor={`${baseId}-key`}>
                  <T>API key</T>
                </Label>
                <Input
                  id={`${baseId}-key`}
                  size="sm"
                  type="password"
                  autoComplete="new-password"
                  value={draft.apiKey}
                  placeholder={
                    draft.hasExistingKey
                      ? gt`Leave blank to keep the saved API key`
                      : draft.allowLoopbackUpstream
                        ? gt`Optional for local loopback upstream`
                        : gt`sk-...`
                  }
                  onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })}
                />
              </div>

              <div className="grid gap-2">
                <Label htmlFor={`${baseId}-model-add`}>
                  <T>Allowed models</T>
                </Label>
                <div className="flex items-center gap-2">
                  <Input
                    id={`${baseId}-model-add`}
                    size="sm"
                    value={newModelId}
                    placeholder={gt`e.g. gpt-5.4`}
                    spellCheck={false}
                    onChange={(event) => setNewModelId(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        handleAddModel();
                      }
                    }}
                  />
                  <Button type="button" size="sm" variant="outline" onClick={handleAddModel}>
                    <PlusIcon aria-hidden />
                    <T>Add</T>
                  </Button>
                </div>
                {draft.models.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {draft.models.map((model) => (
                      <Badge
                        key={model.id}
                        size="sm"
                        variant={model.id === draft.defaultModel ? "info" : "secondary"}
                      >
                        <span className="font-mono">{model.id}</span>
                        <button
                          type="button"
                          className="ml-0.5 inline-flex cursor-pointer items-center opacity-70 hover:opacity-100"
                          aria-label={gt`Remove model ${{ model: model.id }}`}
                          onClick={() => handleRemoveModel(model.id)}
                        >
                          <XIcon className="size-3" />
                        </button>
                      </Badge>
                    ))}
                  </div>
                ) : null}
              </div>

              {draft.models.length > 0 ? (
                <div className="grid gap-1.5">
                  <Label htmlFor={`${baseId}-default-model`}>
                    <T>Default model</T>
                  </Label>
                  <Select
                    value={draft.defaultModel}
                    onValueChange={(value) => {
                      if (value !== null) setDraft({ ...draft, defaultModel: value });
                    }}
                  >
                    <SelectTrigger id={`${baseId}-default-model`} size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {draft.models.map((model) => (
                        <SelectItem key={model.id} value={model.id}>
                          <span className="font-mono">{model.id}</span>
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}

              <div className="grid gap-2">
                <Label>
                  <T>Member access</T>
                </Label>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="xs"
                    variant={draft.memberScope === "all" ? "default" : "outline"}
                    onClick={() => setDraft({ ...draft, memberScope: "all" })}
                  >
                    <T>All family members</T>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant={draft.memberScope === "selected" ? "default" : "outline"}
                    onClick={() => setDraft({ ...draft, memberScope: "selected" })}
                  >
                    <T>Selected members</T>
                  </Button>
                </div>
                {draft.memberScope === "selected" ? (
                  members.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      <T>No family members have joined yet.</T>
                    </p>
                  ) : (
                    <div className="grid gap-1.5 rounded-lg border border-border/70 bg-muted/15 p-2.5">
                      {members.map((member) => {
                        const checked = draft.selectedMemberIds.includes(member.id);
                        return (
                          <label
                            key={member.id}
                            className="flex cursor-pointer items-center gap-2 text-xs text-foreground"
                          >
                            <Checkbox
                              checked={checked}
                              onCheckedChange={(next) => toggleMember(member.id, Boolean(next))}
                            />
                            <span className="truncate" dir={textDirection(member.name)}>
                              {member.name}
                            </span>
                            <span className="text-muted-foreground">
                              (
                              {gt`${plural(
                                { count: member.devices.length },
                                {
                                  one: part`${{ count: member.devices.length }} device`,
                                  other: part`${{ count: member.devices.length }} devices`,
                                },
                              )}`}
                              )
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )
                ) : null}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <Label htmlFor={`${baseId}-rpm`}>
                    <T>Requests / minute</T>
                  </Label>
                  <Input
                    id={`${baseId}-rpm`}
                    size="sm"
                    type="number"
                    min={1}
                    max={600}
                    value={draft.rpmLimit}
                    onChange={(event) => setDraft({ ...draft, rpmLimit: event.target.value })}
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor={`${baseId}-daily`}>
                    <T>Daily request limit</T>
                  </Label>
                  <Input
                    id={`${baseId}-daily`}
                    size="sm"
                    type="number"
                    min={1}
                    max={100_000}
                    value={draft.dailyRequestLimit}
                    onChange={(event) =>
                      setDraft({ ...draft, dailyRequestLimit: event.target.value })
                    }
                  />
                </div>
              </div>

              <div className="flex items-center justify-between rounded-lg border border-border/70 bg-muted/15 px-3 py-2">
                <Label htmlFor={`${baseId}-enabled`}>
                  <T>Channel enabled</T>
                </Label>
                <Switch
                  id={`${baseId}-enabled`}
                  checked={draft.enabled}
                  onCheckedChange={(checked) => setDraft({ ...draft, enabled: Boolean(checked) })}
                />
              </div>
            </div>
          </DialogPanel>

          <DialogFooter>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" size="sm" disabled={busy} aria-busy={busy}>
              {busy ? gt`Saving…` : channel === null ? gt`Add channel` : gt`Save changes`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
