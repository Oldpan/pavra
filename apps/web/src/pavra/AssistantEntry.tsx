import { RegistryContext } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  PAVRA_ASSISTANT_THREAD_PREFIX,
  PAVRA_MEMORY_CHARS,
  PAVRA_MEMORY_LINES,
  type EnvironmentId,
  type PavraAssistantRequest,
  type PavraAssistantSnapshot,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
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
import { m } from "~/i18n/messages";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { buildThreadRouteParams } from "~/threadRoutes";

interface Props {
  readonly placement: "welcome" | "home" | "sidebar";
  readonly environmentId?: EnvironmentId;
  readonly disabled?: boolean;
  readonly onOpen?: (ref: ScopedThreadRef) => void | Promise<unknown>;
}

function useAssistantCommand() {
  const registry = useContext(RegistryContext);
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const request = async (environmentId: EnvironmentId, input: PavraAssistantRequest) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const command = projectEnvironment.pavraAssistant;
      const result = await runAtomCommand(
        registry,
        command,
        { environmentId, input },
        { label: command.label, reportFailure: false, reportDefect: true },
      );
      if (result._tag === "Success") return result.value;
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title:
            input.action === "save" ? gt`Could not save memory` : gt`Could not open your assistant`,
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ??
            gt`Check the connection and try again.`,
        });
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return { busy, request };
}

type Editor = { environmentId: EnvironmentId; label: string; snapshot: PavraAssistantSnapshot };

function MemoryDialog({ editor, close }: { editor: Editor; close: () => void }) {
  const gt = useGT();
  const { request, busy } = useAssistantCommand();
  const [snapshot, setSnapshot] = useState(editor.snapshot);
  const [content, setContent] = useState(snapshot.content);
  const [changed, setChanged] = useState<PavraAssistantSnapshot | null>(null);
  const lines = content.trimEnd().split(/\r\n?|\n/).length;
  const save = async () => {
    const result = await request(editor.environmentId, {
      action: "save",
      id: snapshot.id,
      revision: snapshot.revision,
      content,
    });
    if (!result) return;
    if (result.conflict) {
      setChanged(result);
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
            <Textarea
              rows={9}
              value={content}
              disabled={busy}
              maxLength={PAVRA_MEMORY_CHARS}
              placeholder={gt`What should Pavra remember about you?`}
              aria-label={gt`Assistant memory`}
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
  const current = route?.threadId.startsWith(PAVRA_ASSISTANT_THREAD_PREFIX) ? route : null;
  const [selected, select] = useState<EnvironmentId | null>(null);
  const [editor, edit] = useState<Editor | null>(null);
  const { request, busy } = useAssistantCommand();
  const targets = environments.filter(
    (entry) =>
      entry.serverConfig?.pavraAssistant && canCreateProjectInEnvironment(entry.connection.phase),
  );
  // Never silently redirect a memory edit to another machine when the selected one disconnects.
  const requested = environmentId ?? selected ?? current?.environmentId ?? primary;
  const target =
    requested == null && targets.length === 1
      ? targets[0]
      : targets.find((entry) => entry.environmentId === requested);
  const open = async (memory = false) => {
    if (!target) return;
    const alreadyOpen = memory && current?.environmentId === target.environmentId;
    const snapshot = await request(
      target.environmentId,
      alreadyOpen ? { action: "read" } : { action: "open", initialTitle: gt`Personal assistant` },
    );
    if (!snapshot) return;
    if (memory) {
      if (alreadyOpen && current.threadId !== snapshot.threadId) {
        toastManager.add({
          type: "error",
          title: gt`Reopen your personal assistant to edit memory.`,
        });
        return;
      }
      edit({ environmentId: target.environmentId, label: target.label, snapshot });
    } else {
      const ref = scopeThreadRef(target.environmentId, snapshot.threadId);
      if (onOpen) await onOpen(ref);
      else await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
    }
  };

  const logo = <img src="/pavra-icon.png" alt="" className="size-5 shrink-0 rounded-md" />;
  const label = busy ? gt`Opening…` : gt`Personal assistant`;
  if (placement !== "sidebar") {
    if (!target) return null;
    if (placement === "home") {
      return (
        <Button size="sm" disabled={disabled || busy} onClick={() => void open()}>
          {logo}
          {label}
        </Button>
      );
    }
    return (
      <div className="mb-8 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/30 px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <img src="/pavra-icon.png" alt="" className="size-10 rounded-xl" />
          <div>
            <div className="font-medium">
              <T>Pavra personal assistant</T>
            </div>
            <p className="text-sm text-muted-foreground">
              <T>Continue one conversation and keep your preferences across devices.</T>
            </p>
          </div>
        </div>
        <Button size="sm" variant="outline" disabled={disabled || busy} onClick={() => void open()}>
          {busy ? gt`Opening…` : gt`Open assistant`}
        </Button>
      </div>
    );
  }
  const pickMachine =
    targets.length > 1 || (targets.length > 0 && (!target || environments.length > 1));
  return (
    <>
      {target || pickMachine ? (
        <div className="flex min-w-0 items-center gap-0.5">
          <SidebarMenuButton disabled={!target || busy} onClick={() => void open()}>
            {logo}
            <span className="min-w-0 flex-1 truncate">{label}</span>
          </SidebarMenuButton>
          {pickMachine ? (
            <Menu>
              <MenuTrigger render={<Button size="sm" variant="ghost-muted" disabled={busy} />}>
                <span className="max-w-16 truncate">{target?.label ?? gt`Computer`}</span>
                <ChevronDownIcon />
              </MenuTrigger>
              <MenuPopup>
                {targets.map((entry) => (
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
            disabled={!target || busy}
            title={gt`Assistant memory`}
            aria-label={gt`Assistant memory`}
            onClick={() => void open(true)}
          >
            <BookOpenIcon />
          </Button>
        </div>
      ) : null}
      {editor ? <MemoryDialog editor={editor} close={() => edit(null)} /> : null}
    </>
  );
}
