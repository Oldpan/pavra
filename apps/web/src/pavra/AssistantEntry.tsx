import { RegistryContext } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  PAVRA_MEMORY_CHARS,
  PAVRA_MEMORY_LINES,
  type EnvironmentId,
  type PavraAssistantRequest,
  type PavraAssistantSnapshot,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { BookOpenIcon, CheckIcon, ChevronDownIcon, ServerIcon } from "lucide-react";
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
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuTrigger,
} from "~/components/ui/menu";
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
  buildSupervisorMemoryLoadRequest,
  buildSupervisorOpenRequest,
  classifyMemorySaveResult,
  doesMemorySnapshotMatchTarget,
  isExpectedRoleThread,
  resolvePavraTargets,
  type PavraAgentRole,
  type PavraSupervisorTarget,
} from "./assistantTargets.logic";

interface Props {
  readonly placement: "welcome" | "home" | "sidebar";
  readonly environmentId?: EnvironmentId;
  readonly disabled?: boolean;
  readonly onOpen?: (ref: ScopedThreadRef) => void | Promise<unknown>;
}

type BusyKind = "personal" | "supervisor" | "memory" | null;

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
              : input.role === "supervisor"
                ? gt`Could not open machine supervisor`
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
  readonly role: PavraAgentRole;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly label: string;
  readonly snapshot: PavraAssistantSnapshot;
}

function MemoryDialog({ editor, close }: { readonly editor: Editor; readonly close: () => void }) {
  const gt = useGT();
  const { request, busy } = useAssistantCommand();
  const [snapshot, setSnapshot] = useState(editor.snapshot);
  const [content, setContent] = useState(snapshot.content);
  const [changed, setChanged] = useState<PavraAssistantSnapshot | null>(null);
  const lines = content.trimEnd().split(/\r\n?|\n/).length;
  const isSupervisor = editor.role === "supervisor";
  const save = async () => {
    const result = await request(
      editor.environmentId,
      buildMemorySaveRequest({ role: editor.role, snapshot, content }),
      "memory",
    );
    if (!result) return;
    const outcome = classifyMemorySaveResult({
      role: editor.role,
      expectedThreadId: editor.threadId,
      expectedId: snapshot.id,
      result,
    });
    if (outcome.kind === "mismatch") {
      toastManager.add({
        type: "error",
        title: isSupervisor
          ? gt`Reopen this machine supervisor to edit memory.`
          : gt`Reopen your personal assistant to edit memory.`,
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
            {isSupervisor ? <T>Supervisor memory</T> : <T>Assistant memory</T>}
          </DialogTitle>
          <DialogDescription>
            {isSupervisor
              ? gt`Saved on ${{ computer: editor.label }}. Pavra shares these notes with this machine's supervisor on your next message.`
              : gt`Saved on ${{ computer: editor.label }}. Pavra shares these notes with the selected model on your next message.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-2">
            <Textarea
              rows={9}
              value={content}
              disabled={busy}
              maxLength={PAVRA_MEMORY_CHARS}
              placeholder={
                isSupervisor
                  ? gt`What should this machine supervisor remember?`
                  : gt`What should Pavra remember about you?`
              }
              aria-label={isSupervisor ? gt`Supervisor memory` : gt`Assistant memory`}
              onChange={(event) => setContent(event.target.value)}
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
                <T>Memory changed elsewhere. Compare the latest version before saving.</T>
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
                </div>
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={busy}>
            <T>Cancel</T>
          </Button>
          <Button
            disabled={
              busy || !!changed || lines > PAVRA_MEMORY_LINES || content === snapshot.content
            }
            onClick={() => void save()}
          >
            {busy ? gt`Saving…` : gt`Save memory`}
          </Button>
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

  const openSupervisor = async (supervisor: PavraSupervisorTarget) => {
    if (!supervisor.connected) return;
    const snapshot = await request(
      supervisor.environmentId,
      buildSupervisorOpenRequest(),
      "supervisor",
    );
    if (!snapshot) return;
    if (
      !isExpectedRoleThread("supervisor", snapshot.threadId) ||
      snapshot.threadId !== supervisor.supervisorThreadId
    ) {
      toastManager.add({ type: "error", title: gt`Could not open machine supervisor` });
      return;
    }
    await navigateTo(scopeThreadRef(supervisor.environmentId, snapshot.threadId));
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
      role: "personal",
      environmentId: target.environmentId,
      threadId: snapshot.threadId,
      label: target.label,
      snapshot,
    });
  };

  const openSupervisorMemory = async (supervisor: PavraSupervisorTarget) => {
    if (!supervisor.connected) return;
    const load = buildSupervisorMemoryLoadRequest(supervisor);
    const snapshot = await request(supervisor.environmentId, load.request, "memory");
    if (!snapshot) return;
    if (
      !doesMemorySnapshotMatchTarget({
        role: "supervisor",
        snapshot,
        expectedThreadId: load.expectedThreadId,
      })
    ) {
      toastManager.add({
        type: "error",
        title: gt`Reopen this machine supervisor to edit memory.`,
      });
      return;
    }
    edit({
      role: "supervisor",
      environmentId: supervisor.environmentId,
      threadId: snapshot.threadId,
      label: supervisor.machineName,
      snapshot,
    });
  };

  const logo = <AssistantAvatar className="size-5 rounded-md" />;
  const personalLabel = busyKind === "personal" ? gt`Opening…` : gt`Personal assistant`;
  const supervisorLabel = busyKind === "supervisor" ? gt`Opening…` : gt`Machine supervisor`;
  const supervisorsLabel = busyKind === "supervisor" ? gt`Opening…` : gt`Machine supervisors`;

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
    if (!resolved.personalTarget && resolved.connectedSupervisors.length === 0) return null;
    const onlySupervisor =
      resolved.connectedSupervisors.length === 1 ? resolved.connectedSupervisors[0] : null;
    return (
      <>
        {resolved.personalTarget ? (
          <Button size="sm" disabled={disabled || busy} onClick={() => void openPersonal()}>
            {logo}
            {personalLabel}
          </Button>
        ) : null}
        {onlySupervisor ? (
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || busy}
            onClick={() => void openSupervisor(onlySupervisor)}
          >
            <ServerIcon />
            <span>{supervisorLabel}</span>
            <span className="max-w-28 truncate text-muted-foreground">
              {onlySupervisor.machineName}
            </span>
          </Button>
        ) : resolved.connectedSupervisors.length > 1 ? (
          <Menu>
            <MenuTrigger
              render={<Button size="sm" variant="outline" disabled={disabled || busy} />}
            >
              <ServerIcon />
              <span>{supervisorsLabel}</span>
              <ChevronDownIcon />
            </MenuTrigger>
            <MenuPopup align="start">
              <MenuGroup>
                <MenuGroupLabel>
                  <T>Machine supervisors</T>
                </MenuGroupLabel>
                {resolved.connectedSupervisors.map((machine) => (
                  <MenuItem
                    key={machine.environmentId}
                    onClick={() => void openSupervisor(machine)}
                  >
                    <ServerIcon />
                    <MenuItemLabel>{machine.machineName}</MenuItemLabel>
                  </MenuItem>
                ))}
              </MenuGroup>
            </MenuPopup>
          </Menu>
        ) : null}
      </>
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
  const showSupervisorsRow = resolved.mode === "bound" && resolved.supervisors.length > 0;
  const onlySupervisor = resolved.supervisors.length === 1 ? resolved.supervisors[0] : null;
  const directMemorySupervisor = resolved.activeSupervisor?.connected
    ? resolved.activeSupervisor
    : resolved.connectedSupervisors.length === 1
      ? (resolved.connectedSupervisors[0] ?? null)
      : null;

  if (!showPersonalRow && !showSupervisorsRow && !editor) return null;

  return (
    <>
      {showPersonalRow || showSupervisorsRow ? (
        <div className="@container/pavra grid gap-0.5">
          {showPersonalRow ? (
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
                      <MenuItem
                        key={entry.environmentId}
                        onClick={() => select(entry.environmentId)}
                      >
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
          ) : null}

          {showSupervisorsRow ? (
            onlySupervisor ? (
              <div className="flex min-w-0 items-center gap-0.5">
                <SidebarMenuButton
                  isActive={
                    resolved.activeSupervisor?.environmentId === onlySupervisor.environmentId
                  }
                  disabled={!onlySupervisor.connected || busy}
                  title={supervisorLabel + " · " + onlySupervisor.machineName}
                  onClick={() => void openSupervisor(onlySupervisor)}
                >
                  <ServerIcon />
                  <span className="min-w-0 flex-1 truncate">{supervisorLabel}</span>
                  <span className="max-w-20 shrink-0 truncate text-xs text-muted-foreground @max-[18rem]/pavra:sr-only">
                    {onlySupervisor.connected ? onlySupervisor.machineName : gt`Offline`}
                  </span>
                </SidebarMenuButton>
                <Button
                  size="icon-sm"
                  variant="ghost-muted"
                  disabled={!onlySupervisor.connected || busy}
                  title={gt`Supervisor memory (${{ machine: onlySupervisor.machineName }})`}
                  aria-label={gt`Supervisor memory (${{ machine: onlySupervisor.machineName }})`}
                  onClick={() => void openSupervisorMemory(onlySupervisor)}
                >
                  <BookOpenIcon />
                </Button>
              </div>
            ) : (
              <div className="flex min-w-0 items-center gap-0.5">
                <Menu>
                  <MenuTrigger
                    render={
                      <SidebarMenuButton
                        title={
                          resolved.activeSupervisor
                            ? supervisorsLabel + " · " + resolved.activeSupervisor.machineName
                            : supervisorsLabel
                        }
                        isActive={resolved.activeSupervisor !== null}
                        disabled={resolved.connectedSupervisors.length === 0 || busy}
                      />
                    }
                  >
                    <ServerIcon />
                    <span className="min-w-0 flex-1 truncate">{supervisorsLabel}</span>
                    <span className="max-w-20 shrink-0 truncate text-xs text-muted-foreground @max-[18rem]/pavra:sr-only">
                      {resolved.activeSupervisor
                        ? resolved.activeSupervisor.machineName
                        : String(resolved.connectedSupervisors.length)}
                    </span>
                    <ChevronDownIcon className="shrink-0 opacity-70" />
                  </MenuTrigger>
                  <MenuPopup align="start">
                    <MenuGroup>
                      <MenuGroupLabel>
                        <T>Machine supervisors</T>
                      </MenuGroupLabel>
                      {resolved.supervisors.map((machine) => (
                        <MenuItem
                          key={machine.environmentId}
                          disabled={!machine.connected}
                          onClick={() => void openSupervisor(machine)}
                        >
                          <ServerIcon />
                          <MenuItemLabel>{machine.machineName}</MenuItemLabel>
                          {!machine.connected ? (
                            <MenuItemDetail>{gt`Offline`}</MenuItemDetail>
                          ) : resolved.activeSupervisor?.environmentId === machine.environmentId ? (
                            <CheckIcon className="ms-auto size-3.5 text-muted-foreground" />
                          ) : null}
                        </MenuItem>
                      ))}
                    </MenuGroup>
                  </MenuPopup>
                </Menu>
                {directMemorySupervisor ? (
                  <Button
                    size="icon-sm"
                    variant="ghost-muted"
                    disabled={!directMemorySupervisor.connected || busy}
                    title={gt`Supervisor memory (${{ machine: directMemorySupervisor.machineName }})`}
                    aria-label={gt`Supervisor memory (${{ machine: directMemorySupervisor.machineName }})`}
                    onClick={() => void openSupervisorMemory(directMemorySupervisor)}
                  >
                    <BookOpenIcon />
                  </Button>
                ) : (
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button
                          size="icon-sm"
                          variant="ghost-muted"
                          disabled={resolved.connectedSupervisors.length === 0 || busy}
                          title={gt`Supervisor memory`}
                          aria-label={gt`Supervisor memory`}
                        />
                      }
                    >
                      <BookOpenIcon />
                    </MenuTrigger>
                    <MenuPopup align="end">
                      <MenuGroup>
                        <MenuGroupLabel>
                          <T>Supervisor memory</T>
                        </MenuGroupLabel>
                        {resolved.connectedSupervisors.map((machine) => (
                          <MenuItem
                            key={machine.environmentId}
                            onClick={() => void openSupervisorMemory(machine)}
                          >
                            <BookOpenIcon />
                            <MenuItemLabel>{machine.machineName}</MenuItemLabel>
                          </MenuItem>
                        ))}
                      </MenuGroup>
                    </MenuPopup>
                  </Menu>
                )}
              </div>
            )
          ) : null}
        </div>
      ) : null}
      {editor ? (
        <MemoryDialog
          key={`${editor.role}:${editor.environmentId}:${editor.threadId}`}
          editor={editor}
          close={() => edit(null)}
        />
      ) : null}
    </>
  );
}
