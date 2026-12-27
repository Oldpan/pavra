import { StackActions, useNavigation } from "@react-navigation/native";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { pavraFamilyChatCopy } from "@t3tools/shared/pavra/familyChatCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_MEMORY_CHARS,
  PAVRA_MEMORY_LINES,
  type PavraAssistantRequest,
  type PavraAssistantSnapshot,
} from "@t3tools/contracts/pavraAssistant";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import type { OpenThread } from "../home/HostPressurePill";

import { AssistantAvatar } from "./AssistantAvatar";
import { useOwnerFamilyChat, useOwnerFamilyChatCoordinators } from "./familyChatRuntime";
import {
  buildMemoryReadRequest,
  buildMemorySaveRequest,
  buildPersonalOpenRequest,
  classifyMemorySaveResult,
  doesMemorySnapshotMatchTarget,
  isExpectedRoleThread,
  resolveMobilePavraTargets,
  resolveMobileThreadMemoryTarget,
  type MobilePavraThreadMemoryTarget,
  type PavraAgentRole,
} from "./assistantTargets.logic";

export { resolveMobileThreadMemoryTarget };

type BusyKind = "personal" | "memory" | null;

function useAssistantCommand() {
  const gt = useGT();
  const m = useMessages();
  const command = useAtomCommand(projectEnvironment.pavraAssistant, { reportFailure: false });
  const lock = useRef(false);
  const [busyKind, setBusyKind] = useState<BusyKind>(null);
  const request = async (
    environmentId: EnvironmentId,
    input: PavraAssistantRequest,
    kind: Exclude<BusyKind, null>,
  ) => {
    if (lock.current) return;
    lock.current = true;
    setBusyKind(kind);
    const result = await command({ environmentId, input });
    lock.current = false;
    setBusyKind(null);
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        input.action === "save"
          ? gt`Could not save memory`
          : input.action === "read"
            ? gt`Could not load memory`
            : gt`Could not open your assistant`,
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Check the connection and try again.`,
      );
    }
  };
  return { busy: busyKind !== null, busyKind, request };
}

function FamilyChatsOwnerRow(props: {
  readonly environmentId: EnvironmentId;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const chatCopy = pavraFamilyChatCopy(m);
  const { snapshot } = useOwnerFamilyChat(props.environmentId, true);
  const unread = snapshot?.totalUnreadCount ?? 0;

  return (
    <ListActionRow
      icon="bubble.left.and.bubble.right"
      label={chatCopy.familyChats}
      detail={
        unread > 0
          ? gt`${plural(
              { count: unread },
              {
                one: part`${{ count: unread }} unread`,
                other: part`${{ count: unread }} unread`,
              },
            )}`
          : undefined
      }
      onPress={props.onOpen}
    />
  );
}

export function AssistantEntry(props: {
  readonly environmentId: EnvironmentId | null;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const m = useMessages();
  const chatCopy = pavraFamilyChatCopy(m);
  const navigation = useNavigation();
  const { environments } = useEnvironments();
  const { busy, busyKind, request } = useAssistantCommand();
  const familyCoordinators = useOwnerFamilyChatCoordinators();

  const eligibleFamilyChatHosts =
    props.environmentId !== null
      ? familyCoordinators.chatEligible.filter((host) => host.environmentId === props.environmentId)
      : familyCoordinators.chatEligible;
  const singleFamilyChatHost =
    eligibleFamilyChatHosts.length === 1 ? eligibleFamilyChatHosts[0]! : null;

  const openFamilyChats = (environmentId: EnvironmentId) => {
    navigation.dispatch(StackActions.push("FamilyChats", { role: "owner", environmentId }));
  };

  const familyChatsRow =
    singleFamilyChatHost !== null ? (
      <View className="border-t border-border-subtle">
        <FamilyChatsOwnerRow
          environmentId={singleFamilyChatHost.environmentId}
          onOpen={() => openFamilyChats(singleFamilyChatHost.environmentId)}
        />
      </View>
    ) : eligibleFamilyChatHosts.length > 1 ? (
      <View className="border-t border-border-subtle">
        <Menu
          accessibilityLabel={chatCopy.familyChats}
          accessibilityRole="button"
          title={chatCopy.familyChats}
          actions={eligibleFamilyChatHosts.map((host) => ({
            id: host.environmentId,
            title: host.displayName,
          }))}
          onPressAction={({ nativeEvent }) => {
            const selected = eligibleFamilyChatHosts.find(
              (host) => host.environmentId === nativeEvent.event,
            );
            if (selected) openFamilyChats(selected.environmentId);
          }}
        >
          <View className="bg-grouped-card">
            <ListRowLayout
              icon="bubble.left.and.bubble.right"
              label={chatCopy.familyChats}
              detail={gt`Computer`}
            />
          </View>
        </Menu>
      </View>
    ) : null;

  const resolved = resolveMobilePavraTargets({
    environments,
    selectedEnvironmentId: props.environmentId,
  });

  const personalLabel = gt`Personal assistant`;
  const personalAvatar = <AssistantAvatar size={24} />;

  const openPersonal = async (environmentId: EnvironmentId) => {
    const result = await request(
      environmentId,
      buildPersonalOpenRequest(personalLabel),
      "personal",
    );
    if (!result) return;
    if (!isExpectedRoleThread("personal", result.threadId)) {
      Dialog.alert(gt`Could not open your assistant`);
      return;
    }
    props.onOpenThread({ environmentId, threadId: result.threadId });
  };

  if (resolved.mode === "standalone") {
    const first = resolved.personalTargets[0];
    if (!first) return null;
    if (resolved.personalTargets.length === 1) {
      return (
        <ListActionRow
          leading={personalAvatar}
          label={personalLabel}
          detail={first.label}
          loading={busyKind === "personal"}
          disabled={busy}
          onPress={() => void openPersonal(first.environmentId)}
        />
      );
    }
    return (
      <Menu
        accessibilityLabel={personalLabel}
        accessibilityRole="button"
        actions={resolved.personalTargets.map((entry) => ({
          id: entry.environmentId,
          title: entry.label,
        }))}
        onPressAction={({ nativeEvent }) => {
          const selected = resolved.personalTargets.find(
            (entry) => entry.environmentId === nativeEvent.event,
          );
          if (selected) void openPersonal(selected.environmentId);
        }}
      >
        <View className="bg-grouped-card">
          <ListRowLayout
            leading={personalAvatar}
            label={personalLabel}
            detail={busyKind === "personal" ? gt`Opening…` : gt`Computer`}
          />
        </View>
      </Menu>
    );
  }

  const singleCoordinator =
    resolved.coordinators.length === 1 && resolved.personalTargets.length === 1
      ? resolved.personalTargets[0]
      : null;
  const showCoordinatorMenu =
    resolved.coordinators.length > 1 && resolved.personalTargets.length > 0;

  return (
    <View>
      {singleCoordinator ? (
        <ListActionRow
          leading={personalAvatar}
          label={personalLabel}
          detail={singleCoordinator.label}
          loading={busyKind === "personal"}
          disabled={busy}
          onPress={() => void openPersonal(singleCoordinator.environmentId)}
        />
      ) : showCoordinatorMenu ? (
        <Menu
          accessibilityLabel={personalLabel}
          accessibilityRole="button"
          actions={resolved.coordinators.map((entry) => ({
            id: entry.environmentId,
            title: entry.label,
            subtitle: entry.connected ? undefined : gt`Offline`,
            attributes: entry.connected ? undefined : { disabled: true },
          }))}
          onPressAction={({ nativeEvent }) => {
            const selected = resolved.personalTargets.find(
              (entry) => entry.environmentId === nativeEvent.event,
            );
            if (selected) void openPersonal(selected.environmentId);
          }}
        >
          <View className="bg-grouped-card">
            <ListRowLayout
              leading={personalAvatar}
              label={personalLabel}
              detail={busyKind === "personal" ? gt`Opening…` : gt`Computer`}
            />
          </View>
        </Menu>
      ) : (
        <ListActionRow
          leading={personalAvatar}
          label={personalLabel}
          detail={
            resolved.offlineCoordinatorName
              ? gt`${{ machine: resolved.offlineCoordinatorName }} offline`
              : gt`Coordinator offline`
          }
          disabled
          onPress={() => {}}
        />
      )}
      {familyChatsRow}
    </View>
  );
}

interface Editor {
  readonly role: PavraAgentRole;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly label: string;
  readonly snapshot: PavraAssistantSnapshot;
}

export function useAssistantMemory(target: MobilePavraThreadMemoryTarget | null) {
  const gt = useGT();
  const { busy, request } = useAssistantCommand();
  const [editor, setEditor] = useState<Editor | null>(null);
  const open = async () => {
    if (!target) return;
    const snapshot = await request(
      target.environmentId,
      buildMemoryReadRequest(target.role),
      "memory",
    );
    if (!snapshot) return;
    if (
      !doesMemorySnapshotMatchTarget({
        role: target.role,
        snapshot,
        expectedThreadId: target.threadId,
      })
    ) {
      Dialog.alert(
        target.role === "supervisor"
          ? gt`Reopen this machine supervisor to edit memory.`
          : gt`Reopen your personal assistant to edit memory.`,
      );
      return;
    }
    setEditor({
      role: target.role,
      environmentId: target.environmentId,
      threadId: target.threadId,
      label: target.label,
      snapshot,
    });
  };
  const sheet =
    target &&
    editor &&
    editor.role === target.role &&
    editor.environmentId === target.environmentId &&
    editor.threadId === target.threadId &&
    editor.snapshot.threadId === target.threadId ? (
      <MemorySheet
        key={`${editor.role}:${editor.environmentId}:${editor.threadId}`}
        editor={editor}
        close={() => setEditor(null)}
      />
    ) : null;
  return { open, busy, sheet };
}

function MemorySheet({ editor, close }: { readonly editor: Editor; readonly close: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const pcopy = pavraProactiveCopy(m);
  const { request, busy } = useAssistantCommand();
  const [snapshot, setSnapshot] = useState(editor.snapshot);
  const [content, setContent] = useState(snapshot.content);
  const [changed, setChanged] = useState<PavraAssistantSnapshot | null>(null);
  const tooLong = content.trimEnd().split(/\r\n?|\n/).length > PAVRA_MEMORY_LINES;
  const isSupervisor = editor.role === "supervisor";
  const isTruncated = snapshot.truncated === true || changed?.truncated === true;
  const isReadOnly = isTruncated || snapshot.readOnly === true || changed?.readOnly === true;
  const save = async () => {
    if (isReadOnly) return;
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
      Dialog.alert(
        isSupervisor
          ? gt`Reopen this machine supervisor to edit memory.`
          : gt`Reopen your personal assistant to edit memory.`,
      );
      return;
    }
    if (outcome.kind === "conflict") setChanged(outcome.latest);
    else close();
  };
  return (
    <Sheet
      title={isSupervisor ? gt`Supervisor memory` : gt`Assistant memory`}
      onClose={close}
      dismissDisabled={busy}
    >
      <SheetScrollView
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 12, gap: 12 }}
      >
        <AppText textRole="footnote" className="text-foreground-muted">
          {isSupervisor
            ? gt`Saved on ${{ computer: editor.label }}. Pavra shares these notes with this machine's supervisor on your next message.`
            : gt`Saved on ${{ computer: editor.label }}. Pavra shares these notes with the selected model on your next message.`}
        </AppText>
        {isReadOnly ? (
          <AppText textRole="footnote" className="text-warning-foreground">
            {isTruncated ? pcopy.identityTruncatedReadOnly : pcopy.identityFilteredReadOnly}
          </AppText>
        ) : null}
        <AppTextInput
          multiline
          className="min-h-36 max-h-72"
          scrollEnabled
          textAlignVertical="top"
          maxLength={PAVRA_MEMORY_CHARS}
          value={content}
          editable={!busy && !isReadOnly}
          accessibilityLabel={isSupervisor ? gt`Supervisor memory` : gt`Assistant memory`}
          placeholder={
            isSupervisor
              ? gt`What should this machine supervisor remember?`
              : gt`What should Pavra remember about you?`
          }
          onChangeText={(next) => {
            if (isReadOnly) return;
            setContent(next);
          }}
        />
        <AppText
          textRole="footnote"
          className="text-foreground-muted"
        >{gt`Leave out passwords and keys.`}</AppText>
        {tooLong ? (
          <AppText
            textRole="footnote"
            className="text-danger-foreground"
          >{gt`Keep memory within 200 lines.`}</AppText>
        ) : null}
        {changed ? (
          <View className="gap-3">
            {!changed.readOnly && !changed.truncated ? (
              <AppText textRole="body">{gt`Memory changed elsewhere. Compare the latest version before saving.`}</AppText>
            ) : null}
            <AppText selectable textRole="footnote">
              {changed.content || gt`Empty memory`}
            </AppText>
            <Button
              tone="secondary"
              label={gt`Load latest`}
              onPress={() => {
                setSnapshot(changed);
                setContent(changed.content);
                setChanged(null);
              }}
            />
            {!changed.readOnly && !changed.truncated ? (
              <Button
                tone="secondary"
                label={gt`Keep my draft`}
                onPress={() => {
                  setSnapshot(changed);
                  setChanged(null);
                }}
              />
            ) : null}
          </View>
        ) : null}
        {!isReadOnly ? (
          <Button
            fullWidth
            tone="primary"
            label={gt`Save memory`}
            loading={busy}
            disabled={!!changed || tooLong || content === snapshot.content}
            onPress={() => void save()}
          />
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}
