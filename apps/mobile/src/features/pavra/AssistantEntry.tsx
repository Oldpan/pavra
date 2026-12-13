import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  PAVRA_MEMORY_CHARS,
  PAVRA_MEMORY_LINES,
  type EnvironmentId,
  type PavraAssistantRequest,
  type PavraAssistantSnapshot,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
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

function useAssistantCommand() {
  const gt = useGT();
  const m = useMessages();
  const command = useAtomCommand(projectEnvironment.pavraAssistant, { reportFailure: false });
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const request = async (environmentId: EnvironmentId, input: PavraAssistantRequest) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const result = await command({ environmentId, input });
      if (result._tag === "Success") return result.value;
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(
          input.action === "save" ? gt`Could not save memory` : gt`Could not open your assistant`,
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
            gt`Check the connection and try again.`,
        );
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return { busy, request };
}

export function AssistantEntry(props: {
  readonly environmentId: EnvironmentId | null;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const { busy, request } = useAssistantCommand();
  const targets = environments.filter(
    (entry) =>
      (props.environmentId === null || props.environmentId === entry.environmentId) &&
      entry.serverConfig?.pavraAssistant &&
      canCreateProjectInEnvironment(entry.connection.phase),
  );
  const first = targets[0];
  if (!first) return null;
  const label = gt`Personal assistant`;
  const open = async (environmentId: EnvironmentId) => {
    const result = await request(environmentId, { action: "open", initialTitle: label });
    if (result) props.onOpenThread({ environmentId, threadId: result.threadId });
  };
  if (targets.length === 1) {
    return (
      <ListActionRow
        icon="brain"
        label={label}
        detail={first.label}
        loading={busy}
        onPress={() => void open(first.environmentId)}
      />
    );
  }
  return (
    <Menu
      accessibilityLabel={label}
      accessibilityRole="button"
      actions={targets.map((entry) => ({ id: entry.environmentId, title: entry.label }))}
      onPressAction={({ nativeEvent }) => {
        const selected = targets.find((entry) => entry.environmentId === nativeEvent.event);
        if (selected) void open(selected.environmentId);
      }}
    >
      <View>
        <ListRowLayout icon="brain" label={label} detail={busy ? gt`Opening…` : gt`Computer`} />
      </View>
    </Menu>
  );
}

interface Editor {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly snapshot: PavraAssistantSnapshot;
}

export function useAssistantMemory(environmentId: EnvironmentId, threadId: string, label: string) {
  const gt = useGT();
  const { busy, request } = useAssistantCommand();
  const [editor, setEditor] = useState<Editor | null>(null);
  const open = async () => {
    const snapshot = await request(environmentId, { action: "read" });
    if (!snapshot) return;
    if (snapshot.threadId !== threadId) {
      Dialog.alert(gt`Reopen your personal assistant to edit memory.`);
      return;
    }
    setEditor({ environmentId, label, snapshot });
  };
  const sheet =
    editor && editor.environmentId === environmentId && editor.snapshot.threadId === threadId ? (
      <MemorySheet editor={editor} close={() => setEditor(null)} />
    ) : null;
  return { open, busy, sheet };
}

function MemorySheet({ editor, close }: { readonly editor: Editor; readonly close: () => void }) {
  const gt = useGT();
  const { request, busy } = useAssistantCommand();
  const [snapshot, setSnapshot] = useState(editor.snapshot);
  const [content, setContent] = useState(snapshot.content);
  const [changed, setChanged] = useState<PavraAssistantSnapshot | null>(null);
  const tooLong = content.trimEnd().split(/\r\n?|\n/).length > PAVRA_MEMORY_LINES;
  const save = async () => {
    const result = await request(editor.environmentId, {
      action: "save",
      id: snapshot.id,
      revision: snapshot.revision,
      content,
    });
    if (!result) return;
    if (result.conflict) setChanged(result);
    else close();
  };
  return (
    <Sheet title={gt`Assistant memory`} onClose={close} dismissDisabled={busy}>
      <SheetScrollView
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 12, gap: 12 }}
      >
        <AppText textRole="footnote" className="text-foreground-muted">
          {gt`Saved on ${{ computer: editor.label }}. Pavra shares these notes with the selected model on your next message.`}
        </AppText>
        <AppTextInput
          multiline
          className="min-h-36 max-h-72"
          scrollEnabled
          textAlignVertical="top"
          maxLength={PAVRA_MEMORY_CHARS}
          value={content}
          editable={!busy}
          accessibilityLabel={gt`Assistant memory`}
          placeholder={gt`What should Pavra remember about you?`}
          onChangeText={setContent}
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
            <AppText textRole="body">{gt`Memory changed elsewhere. Compare the latest version before saving.`}</AppText>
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
            <Button
              tone="secondary"
              label={gt`Keep my draft`}
              onPress={() => {
                setSnapshot(changed);
                setChanged(null);
              }}
            />
          </View>
        ) : null}
        <Button
          fullWidth
          tone="primary"
          label={gt`Save memory`}
          loading={busy}
          disabled={!!changed || tooLong || content === snapshot.content}
          onPress={() => void save()}
        />
      </SheetScrollView>
    </Sheet>
  );
}
