import { RegistryContext } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  PAVRA_MEMORY_CHARS,
  PAVRA_MEMORY_LINES,
  type PavraAssistantRequest,
  type PavraAssistantSnapshot,
} from "@t3tools/contracts/pavraAssistant";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { T, useGT, useMessages } from "gt-react";
import { BookOpenIcon, ChevronDownIcon } from "lucide-react";
import { useContext, useRef, useState } from "react";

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
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SidebarMenuButton } from "~/components/ui/sidebar";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { useThreadRouteRef } from "~/hooks/useThreadRouteTarget";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { buildThreadRouteParams } from "~/threadRoutes";

import { AssistantAvatar } from "./AssistantAvatar";
import {
  buildMemorySaveRequest,
  buildPersonalMemoryLoadRequest,
  buildPersonalOpenRequest,
  classifyMemorySaveResult,
  doesMemorySnapshotMatchTarget,
  isExpectedRoleThread,
  resolvePavraTargets,
} from "./assistantTargets.logic";

interface Props {
  readonly placement: "welcome" | "home" | "sidebar";
  readonly environmentId?: EnvironmentId;
  readonly disabled?: boolean;
  readonly onOpen?: (ref: ScopedThreadRef) => void | Promise<unknown>;
}

type BusyKind = "personal" | "memory" | null;

function useAssistantCommand() {
  const registry = useContext(RegistryContext);
  const gt = useGT();
  const m = useMessages();
  const [busyKind, setBusyKind] = useState<BusyKind>(null);
  const lock = useRef(false);
  const request = async (
    environmentId: EnvironmentId,
    input: PavraAssistantRequest,
    kind: Exclude<BusyKind, null>,
  ) => {
    if (lock.current) return;
    lock.current = true;
    setBusyKind(kind);
    const command = projectEnvironment.pavraAssistant;
    const result = await runAtomCommand(
      registry,
      command,
      { environmentId, input },
      { label: command.label, reportFailure: false, reportDefect: true },
    );
    lock.current = false;
    setBusyKind(null);
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title:
          input.action === "save"
            ? gt`Could not save memory`
            : input.action === "read"
              ? gt`Could not load memory`
              : gt`Could not open your assistant`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Check the connection and try again.`,
      });
    }
  };
  return { busy: busyKind !== null, busyKind, request };
}

interface Editor {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly label: string;
  readonly snapshot: PavraAssistantSnapshot;
}

function MemoryDialog({ editor, close }: { readonly editor: Editor; readonly close: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const pcopy = pavraProactiveCopy(m);
  const { request, busy } = useAssistantCommand();
  const [snapshot, setSnapshot] = useState(editor.snapshot);
  const [content, setContent] = useState(snapshot.content);
  const [changed, setChanged] = useState<PavraAssistantSnapshot | null>(null);
  const lines = content.trimEnd().split(/\r\n?|\n/).length;
  const isTruncated = snapshot.truncated === true || changed?.truncated === true;
  const isReadOnly = isTruncated || snapshot.readOnly === true || changed?.readOnly === true;
  const save = async () => {
    if (isReadOnly) return;
    const result = await request(
      editor.environmentId,
      buildMemorySaveRequest({ role: "personal", snapshot, content }),
      "memory",
    );
    if (!result) return;
    const outcome = classifyMemorySaveResult({
      role: "personal",
      expectedThreadId: editor.threadId,
      expectedId: snapshot.id,
      result,
    });
    if (outcome.kind === "mismatch") {
      toastManager.add({
        type: "error",
        title: gt`Reopen your personal assistant to edit memory.`,
      });
      return;
    }
    if (outcome.kind === "conflict") {
      setChanged(outcome.latest);
      return;
    }
    toastManager.add({ type: "success", title: gt`Memory saved` });
    close();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Assistant memory</T>
          </DialogTitle>
          <DialogDescription>
            {gt`Saved on ${{ computer: editor.label }}. Pavra shares these notes with the selected model on your next message.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-2">
            {isReadOnly ? (
              <div
                role="status"
                className="rounded-xl border border-warning/35 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
              >
                {isTruncated ? pcopy.identityTruncatedReadOnly : pcopy.identityFilteredReadOnly}
              </div>
            ) : null}
            <Textarea
              rows={9}
              value={content}
              readOnly={isReadOnly}
              disabled={busy}
              maxLength={PAVRA_MEMORY_CHARS}
              placeholder={gt`What should Pavra remember about you?`}
              aria-label={gt`Assistant memory`}
              onChange={(event) => {
                if (isReadOnly) return;
                setContent(event.target.value);
              }}
            />
            <div className="flex justify-between gap-2 text-xs text-muted-foreground">
              <T>Leave out passwords and keys.</T>
              <span className="tabular-nums">
                {content.length.toLocaleString()} / {PAVRA_MEMORY_CHARS.toLocaleString()}
              </span>
            </div>
            {lines > PAVRA_MEMORY_LINES ? (
              <p role="alert" className="text-sm text-destructive">
                <T>Keep memory within 200 lines.</T>
              </p>
            ) : null}
            {changed ? (
              <div role="alert" className="grid gap-2 text-sm">
                {!changed.readOnly && !changed.truncated ? (
                  <T>Memory changed elsewhere. Compare the latest version before saving.</T>
                ) : null}
                <pre className="max-h-32 overflow-auto rounded-lg bg-muted p-3 whitespace-pre-wrap">
                  {changed.content || gt`Empty memory`}
                </pre>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setSnapshot(changed);
                      setContent(changed.content);
                      setChanged(null);
                    }}
                  >
                    <T>Load latest</T>
                  </Button>
                  {!changed.readOnly && !changed.truncated ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setSnapshot(changed);
                        setChanged(null);
                      }}
                    >
                      <T>Keep my draft</T>
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={busy}>
            {isReadOnly ? <T>Close</T> : <T>Cancel</T>}
          </Button>
          {!isReadOnly ? (
            <Button
              disabled={
                busy || !!changed || lines > PAVRA_MEMORY_LINES || content === snapshot.content
              }
              onClick={() => void save()}
            >
              {busy ? gt`Saving…` : gt`Save memory`}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function AssistantEntry({ placement, environmentId, disabled, onOpen }: Props) {
  const gt = useGT();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const primary = usePrimaryEnvironmentId();
  const route = useThreadRouteRef();
  const [selected, select] = useState<EnvironmentId | null>(null);
  const [editor, edit] = useState<Editor | null>(null);
  const { request, busy, busyKind } = useAssistantCommand();

  const resolved = resolvePavraTargets({
    environments,
    route,
    primaryEnvironmentId: primary,
    ...(environmentId !== undefined ? { requestedEnvironmentId: environmentId } : {}),
    selectedEnvironmentId: selected,
  });

  const navigateTo = async (ref: ScopedThreadRef) => {
    if (onOpen) await onOpen(ref);
    else await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };

  const openPersonal = async () => {
    const target = resolved.personalTarget;
    if (!target) return;
    const snapshot = await request(
      target.environmentId,
      buildPersonalOpenRequest(gt`Personal assistant`),
      "personal",
    );
    if (!snapshot) return;
    if (!isExpectedRoleThread("personal", snapshot.threadId)) {
      toastManager.add({ type: "error", title: gt`Could not open your assistant` });
      return;
    }
    await navigateTo(scopeThreadRef(target.environmentId, snapshot.threadId));
  };

  const openPersonalMemory = async () => {
    const target = resolved.personalTarget;
    if (!target) return;
    const load = buildPersonalMemoryLoadRequest({
      targetEnvironmentId: target.environmentId,
      activePersonalRoute: resolved.activePersonalRoute,
      initialTitle: gt`Personal assistant`,
    });
    const snapshot = await request(target.environmentId, load.request, "memory");
    if (!snapshot) return;
    if (
      !doesMemorySnapshotMatchTarget({
        role: "personal",
        snapshot,
        expectedThreadId: load.expectedThreadId,
      })
    ) {
      toastManager.add({
        type: "error",
        title: gt`Reopen your personal assistant to edit memory.`,
      });
      return;
    }
    edit({
      environmentId: target.environmentId,
      threadId: snapshot.threadId,
      label: target.label,
      snapshot,
    });
  };

  const logo = <AssistantAvatar className="size-5 rounded-md" />;
  const personalLabel = busyKind === "personal" ? gt`Opening…` : gt`Personal assistant`;

  if (placement === "welcome") {
    if (!resolved.personalTarget) return null;
    return (
      <div className="mb-8 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/30 px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <AssistantAvatar className="size-11 shrink-0" />
          <div>
            <div className="font-medium">
              <T>Pavra personal assistant</T>
            </div>
            <p className="text-sm text-muted-foreground">
              <T>Continue one conversation and keep your preferences across devices.</T>
            </p>
          </div>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || busy}
          onClick={() => void openPersonal()}
        >
          {busyKind === "personal" ? gt`Opening…` : gt`Open assistant`}
        </Button>
      </div>
    );
  }

  if (placement === "home") {
    if (!resolved.personalTarget) return null;
    return (
      <Button size="sm" disabled={disabled || busy} onClick={() => void openPersonal()}>
        {logo}
        {personalLabel}
      </Button>
    );
  }

  const pickPersonalMachine =
    resolved.mode === "standalone"
      ? resolved.personalTargets.length > 1 ||
        (resolved.personalTargets.length > 0 &&
          (!resolved.personalTarget || environments.length > 1))
      : resolved.personalTargets.length > 1 ||
        (resolved.personalTargets.length > 0 && resolved.personalTarget === null);
  const showPersonalRow =
    resolved.mode === "bound" || resolved.personalTarget !== null || pickPersonalMachine;

  if (!showPersonalRow && !editor) return null;

  return (
    <>
      {showPersonalRow ? (
        <div className="@container/pavra grid gap-0.5">
          <div className="flex min-w-0 items-center gap-0.5">
            <SidebarMenuButton
              isActive={
                resolved.personalTarget !== null &&
                resolved.activePersonalRoute?.environmentId ===
                  resolved.personalTarget.environmentId
              }
              disabled={!resolved.personalTarget || busy}
              title={
                resolved.coordinatorOffline
                  ? resolved.offlineCoordinatorName
                    ? gt`${{ machine: resolved.offlineCoordinatorName }} offline`
                    : gt`Coordinator offline`
                  : resolved.mode === "bound" && resolved.personalTarget
                    ? personalLabel + " · " + resolved.personalTarget.label
                    : personalLabel
              }
              onClick={() => void openPersonal()}
            >
              {logo}
              <span className="min-w-0 flex-1 truncate">{personalLabel}</span>
              {resolved.coordinatorOffline ? (
                <span className="shrink-0 truncate text-xs text-muted-foreground">
                  <T>Offline</T>
                </span>
              ) : resolved.mode === "bound" && resolved.personalTarget ? (
                <span className="max-w-20 shrink-0 truncate text-xs text-muted-foreground @max-[18rem]/pavra:sr-only">
                  {resolved.personalTarget.label}
                </span>
              ) : null}
            </SidebarMenuButton>
            {pickPersonalMachine ? (
              <Menu>
                <MenuTrigger render={<Button size="sm" variant="ghost-muted" disabled={busy} />}>
                  <span className="max-w-16 truncate">
                    {resolved.personalTarget?.label ?? gt`Computer`}
                  </span>
                  <ChevronDownIcon />
                </MenuTrigger>
                <MenuPopup>
                  {resolved.personalTargets.map((entry) => (
                    <MenuItem key={entry.environmentId} onClick={() => select(entry.environmentId)}>
                      <MenuItemLabel>{entry.label}</MenuItemLabel>
                    </MenuItem>
                  ))}
                </MenuPopup>
              </Menu>
            ) : null}
            <Button
              size="icon-sm"
              variant="ghost-muted"
              disabled={!resolved.personalTarget || busy}
              title={gt`Assistant memory`}
              aria-label={gt`Assistant memory`}
              onClick={() => void openPersonalMemory()}
            >
              <BookOpenIcon />
            </Button>
          </div>
        </div>
      ) : null}
      {editor ? (
        <MemoryDialog
          key={`personal:${editor.environmentId}:${editor.threadId}`}
          editor={editor}
          close={() => edit(null)}
        />
      ) : null}
    </>
  );
}
