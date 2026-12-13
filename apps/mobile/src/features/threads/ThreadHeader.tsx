import { useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  isPavraPersonalThread,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { shellEnvironment } from "../../state/shell";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

import { resolveMobileThreadMemoryTarget, useAssistantMemory } from "../pavra/AssistantEntry";
import {
  PersonalAssistantHeader,
  type PersonalHeaderDevinAction,
} from "../pavra/PersonalAssistantHeader";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import type { ThreadInspectorMode } from "./thread-inspector-navigation";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import {
  threadTerminalMenu,
  useThreadGitMenuDefinition,
  type ThreadGitControlsProps,
} from "./ThreadGitControls";

export function ThreadHeader(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly subtitleAccent?: boolean;
  readonly gitControls: ThreadGitControlsProps;
  readonly onReturnToThread?: () => void;
  readonly draft?: boolean;
  readonly hasThreadCwd: boolean;
  readonly cwd: string | null;
  readonly inspectorMode: ThreadInspectorMode | null;
  readonly onOpenFilesInspector: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const goBack = useWorkspaceBackNavigation();
  const { toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const gitMenu = useThreadGitMenuDefinition(props.gitControls);
  const terminalMenu = threadTerminalMenu(props.gitControls, m);
  const environmentId = EnvironmentId.make(String(props.gitControls.environmentId));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
  const memoryTarget = resolveMobileThreadMemoryTarget({
    environmentId,
    threadId: props.gitControls.threadId,
    serverConfig,
  });
  const memory = useAssistantMemory(memoryTarget);
  const actions: AppBarAction[] = [];
  if (memoryTarget) {
    actions.push({
      accessibilityLabel:
        memoryTarget.role === "supervisor" ? gt`Supervisor memory` : gt`Assistant memory`,
      icon: "brain",
      disabled: memory.busy,
      onPress: memory.open,
    });
  }
  if (props.hasThreadCwd) {
    actions.push({
      accessibilityLabel: filesVisible ? gt`Close files` : gt`Open files`,
      icon: "folder",
      selected: filesVisible,
      disabled: !props.gitControls.canOpenFiles,
      separateBackground: false,
      onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
    });
  }
  const openInDevin: PersonalHeaderDevinAction | null =
    props.cwd && serverConfig?.availableEditors.includes("devin")
      ? {
          title: gt`Open in ${{ editor: "Devin" }}`,
          subtitle: serverConfig.environment.label,
          disabled: !canOperate,
          onPress: async () => {
            if (!props.cwd || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
              return;
            const result = await openInEditor({
              environmentId,
              input: { cwd: props.cwd, editor: "devin" },
            });
            if (AsyncResult.isFailure(result)) {
              Dialog.alert(gt`Open in ${{ editor: "Devin" }}`, String(Cause.squash(result.cause)));
            }
          },
        }
      : null;
  if (openInDevin) {
    actions.push({
      accessibilityLabel: openInDevin.title,
      icon: "desktopcomputer",
      subtitle: openInDevin.subtitle,
      overflowOnly: true,
      disabled: openInDevin.disabled,
      onPress: openInDevin.onPress,
    });
  }
  const menus = [gitMenu, terminalMenu].filter((menu): menu is AppBarMenu => menu !== null);
  const toggleFiles = filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector;
  const standardBar = (
    <AppBar
      title={props.title}
      subtitle={props.subtitle}
      subtitleAccent={props.subtitleAccent}
      onBackToList={goBack}
      backInSplitView={
        props.onReturnToThread
          ? {
              accessibilityLabel: gt`Return to chat`,
              icon: "chevron.left",
              onPress: props.onReturnToThread,
            }
          : undefined
      }
      actions={actions}
      menus={menus}
      hideBottomBorder
    />
  );
  const isPersonalAndroid =
    Platform.OS === "android" &&
    !props.draft &&
    isPavraPersonalThread(String(props.gitControls.threadId));

  return (
    <>
      {isPersonalAndroid ? (
        <PersonalAssistantHeader
          fallbackTitle={props.title}
          memoryTarget={memoryTarget}
          memoryBusy={memory.busy}
          onOpenMemory={memory.open}
          hasThreadCwd={props.hasThreadCwd}
          canOpenFiles={props.gitControls.canOpenFiles}
          filesVisible={filesVisible}
          onToggleFiles={toggleFiles}
          onBackToList={goBack}
          onReturnToThread={props.onReturnToThread}
          gitMenu={gitMenu}
          terminalMenu={terminalMenu}
          openInDevin={openInDevin}
          fallback={standardBar}
        />
      ) : (
        standardBar
      )}
      {memory.sheet}
    </>
  );
}
