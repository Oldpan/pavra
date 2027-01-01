import {
  resolveActiveSpacePage,
  resolveOpenEditorThreadId,
  type PendingSpacePageReturn,
} from "@t3tools/client-runtime/pavra/journal";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import IconCheckbox from "@tabler/icons-react-native/IconCheckbox";
import IconSquare from "@tabler/icons-react-native/IconSquare";
import {
  buildSpaceSectionEditPrompt,
  checklistProgress,
  pageRows,
  pageSections,
  togglePageRow,
  type PageRow,
  type PageSection,
} from "@t3tools/shared/pavra/spacePage";
import type { AssistantSession, AssistantSpace } from "@t3tools/client-runtime/pavra/workspace";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_PAGE_CHARS,
  type PavraSpacePage,
  type PavraSpacePageChange,
} from "@t3tools/contracts/pavraJournal";
import type {
  PavraSpaceAppChange,
  PavraSpaceAppSnapshot,
  PavraSpaceHostContext,
} from "@t3tools/contracts/pavraSpace";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskCopy } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Keyboard, Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Notice } from "../../components/ui/Notice";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { shareGeneratedAttachment } from "../../lib/attachmentDownload";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { projectEnvironment } from "../../state/projects";
import {
  appendComposerDraftText,
  getComposerDraftSnapshot,
  setComposerDraftText,
} from "../../state/use-composer-drafts";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import {
  canConfirmSpacePageRestore,
  canExportSpaceHtml,
  evaluateSpacePageDraft,
  shouldShowSpaceDrawerPreview,
  toggleSpacePageChecklist,
  type RestoreVersionConfirmation,
  type SpacePageDraft,
} from "./AssistantSpacePage.logic";
import { InteractiveSpaceWebView } from "./InteractiveSpaceWebView";
import { usePersonalChatTheme } from "./PersonalChatTheme";

const IDLE_SPACE_APP_ATOM = Atom.make(AsyncResult.initial<PavraSpaceAppSnapshot, never>());

function resolveSpaceAppThreadRef(
  session: AssistantSession,
  editorThreadId: ThreadId | null | undefined,
) {
  const currentChat = session.workspace.chats.find(
    (chat) => chat.threadId === session.threadRef.threadId,
  );
  const isEditorOrArchived =
    (currentChat !== undefined && (currentChat.pageEditor === true || currentChat.archived)) ||
    (editorThreadId != null && editorThreadId === session.threadRef.threadId);
  return isEditorOrArchived
    ? { environmentId: session.threadRef.environmentId, threadId: session.workspace.mainThreadId }
    : session.threadRef;
}

async function exportSpaceHtmlDocument(input: {
  readonly runMemoryCommand: (arg: {
    readonly environmentId: AssistantSession["threadRef"]["environmentId"];
    readonly input: {
      readonly action: "exportSpaceHtml";
      readonly threadId: AssistantSession["threadRef"]["threadId"];
      readonly spaceId: string;
    };
  }) => Promise<
    | {
        readonly _tag: "Success";
        readonly value: {
          readonly kind: string;
          readonly filename?: string;
          readonly html?: string;
        };
      }
    | { readonly _tag: string }
  >;
  readonly environmentId: AssistantSession["threadRef"]["environmentId"];
  readonly threadId: AssistantSession["threadRef"]["threadId"];
  readonly spaceId: string;
}): Promise<boolean> {
  try {
    const outcome = await input.runMemoryCommand({
      environmentId: input.environmentId,
      input: {
        action: "exportSpaceHtml",
        threadId: input.threadId,
        spaceId: input.spaceId,
      },
    });
    if (
      outcome._tag !== "Success" ||
      !("value" in outcome) ||
      outcome.value.kind !== "spaceHtml" ||
      typeof outcome.value.html !== "string"
    ) {
      return false;
    }
    const rawName = (outcome.value.filename ?? "").trim() || `${input.spaceId}.html`;
    const name = /\.html?$/i.test(rawName) ? rawName : `${rawName}.html`;
    return await shareGeneratedAttachment({
      bytes: new TextEncoder().encode(outcome.value.html),
      attachment: { name, mimeType: "text/html" },
      signal: new AbortController().signal,
    });
  } catch {
    return false;
  }
}

type SpacePageMutationResult =
  | { readonly status: "ok"; readonly page: PavraSpacePage }
  | { readonly status: "failed" }
  | { readonly status: "aborted" };

function useSpacePageMutation(session: AssistantSession, spaceId: string) {
  const canUpdate = useAtomValue(
    projectEnvironment.pavraUpdateSpacePage.permissionAtom(session.threadRef.environmentId),
  );
  const update = useAtomCommand(projectEnvironment.pavraUpdateSpacePage, { reportFailure: false });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [pendingReturn, setPendingReturn] = useState<PendingSpacePageReturn | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ignore async RPC completions after switching spaces, chats, or unmounting.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = async (
    key: string,
    revision: string,
    change: PavraSpacePageChange,
  ): Promise<SpacePageMutationResult> => {
    if (!canUpdate || inFlight.current) return { status: "aborted" };
    inFlight.current = true;
    setBusyKey(key);
    let outcome: Awaited<ReturnType<typeof update>>;
    try {
      outcome = await update({
        environmentId: session.threadRef.environmentId,
        input: { threadId: session.threadRef.threadId, spaceId, revision, change },
      });
    } catch {
      inFlight.current = false;
      if (!mounted.current) return { status: "aborted" };
      setBusyKey(null);
      return { status: "failed" };
    }
    inFlight.current = false;
    if (!mounted.current) return { status: "aborted" };
    setBusyKey(null);
    if (outcome._tag === "Success" && outcome.value.spaceId === spaceId) {
      setPendingReturn({ fromRevision: revision, page: outcome.value });
      return { status: "ok", page: outcome.value };
    }
    return { status: "failed" };
  };

  return { canUpdate, busy: busyKey !== null, busyKey, pendingReturn, run };
}

function PageContentRows({
  content,
  interactive,
  disabled = false,
  onToggleCheck,
  onEditSection,
}: {
  readonly content: string;
  readonly interactive: boolean;
  readonly disabled?: boolean;
  readonly onToggleCheck?: (index: number) => void;
  readonly onEditSection?: (section: PageSection) => void;
}) {
  const theme = usePersonalChatTheme();
  const pCopy = pavraProactiveCopy(useMessages());
  const rows = pageRows(content);
  const { total, done } = checklistProgress(rows);

  const renderRow = (row: PageRow) => {
    if (row.type === "heading") {
      return (
        <Text key={row.index} accessibilityRole="header" className="pt-1 font-t3-semibold text-lg">
          {row.text}
        </Text>
      );
    }
    if (row.type === "choice") {
      const readOnly = !interactive || !onToggleCheck;
      return (
        <Pressable
          key={row.index}
          accessibilityRole="radio"
          accessibilityState={{ checked: row.checked, disabled: disabled || readOnly }}
          accessibilityLabel={row.text}
          disabled={disabled || readOnly}
          onPress={() => onToggleCheck?.(row.index)}
          className={cn(
            "flex-row items-start gap-2.5 py-1",
            !readOnly && "min-h-11 active:opacity-60",
            disabled && "opacity-50",
          )}
        >
          <View
            className="mt-1 size-5 items-center justify-center rounded-full border"
            style={{ borderColor: theme.timestampColor }}
          >
            {row.checked && <View className="size-2.5 rounded-full bg-foreground" />}
          </View>
          <Text className="min-w-0 flex-1 text-base leading-relaxed">{row.text}</Text>
        </Pressable>
      );
    }
    if (row.type === "check") {
      const Check = row.checked ? IconCheckbox : IconSquare;
      if (interactive && onToggleCheck) {
        return (
          <Pressable
            key={row.index}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: row.checked, disabled }}
            accessibilityLabel={row.text}
            disabled={disabled}
            onPress={() => onToggleCheck(row.index)}
            className={cn(
              "min-h-11 flex-row items-start gap-2.5 py-1 active:opacity-60",
              disabled && "opacity-50",
            )}
          >
            <View className="pt-0.5">
              <Check color={theme.timestampColor} size={22} />
            </View>
            <Text
              className={cn(
                "min-w-0 flex-1 text-base leading-relaxed",
                row.checked && "text-foreground-muted line-through",
              )}
            >
              {row.text}
            </Text>
          </Pressable>
        );
      }
      return (
        <View
          key={row.index}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: row.checked, disabled: true }}
          className="flex-row items-start gap-2.5 py-0.5"
        >
          <View className="pt-0.5">
            <Check color={theme.timestampColor} size={20} />
          </View>
          <Text
            className={cn(
              "min-w-0 flex-1 text-base leading-relaxed",
              row.checked && "text-foreground-muted line-through",
            )}
          >
            {row.text}
          </Text>
        </View>
      );
    }
    if (row.type === "bullet") {
      return (
        <View key={row.index} className="flex-row items-start gap-2.5">
          <Text className="text-base leading-relaxed text-foreground-muted">•</Text>
          <Text className="min-w-0 flex-1 text-base leading-relaxed">{row.text}</Text>
        </View>
      );
    }
    return (
      <Text key={row.index} className="text-base leading-relaxed">
        {row.text}
      </Text>
    );
  };

  if (onEditSection) {
    const sections = pageSections(content);
    return (
      <View className="gap-1">
        {total > 1 && (
          <View className="flex-row items-center gap-3 py-1">
            <View
              className="h-1 flex-1 overflow-hidden rounded-full"
              style={{ backgroundColor: theme.controlBorder }}
            >
              <View
                className="h-full rounded-full bg-primary"
                style={{ width: `${(done * 100) / total}%` }}
              />
            </View>
            <Text className="text-xs text-foreground-muted">
              {done} / {total}
            </Text>
          </View>
        )}
        {sections.map((section, idx) => (
          <View
            key={section.id}
            className={cn(
              "flex-row items-start gap-2 py-2",
              idx > 0 && "border-t border-border-subtle",
            )}
          >
            <View className="min-w-0 flex-1 gap-1.5">{section.rows.map(renderRow)}</View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                section.heading ? `${pCopy.editSection}: ${section.heading}` : pCopy.editSection
              }
              accessibilityState={{ disabled }}
              disabled={disabled}
              hitSlop={6}
              onPress={() => onEditSection(section)}
              className={cn(
                "h-11 w-11 shrink-0 items-center justify-center rounded-full active:opacity-60",
                disabled && "opacity-40",
              )}
            >
              <SymbolView name="pencil" size={15} tintColorClassName="accent-foreground-muted" />
            </Pressable>
          </View>
        ))}
      </View>
    );
  }

  return (
    <View className="gap-2">
      {total > 1 && (
        <View className="flex-row items-center gap-3 py-1">
          <View
            className="h-1 flex-1 overflow-hidden rounded-full"
            style={{ backgroundColor: theme.controlBorder }}
          >
            <View
              className="h-full rounded-full bg-primary"
              style={{ width: `${(done * 100) / total}%` }}
            />
          </View>
          <Text className="text-xs text-foreground-muted">
            {done} / {total}
          </Text>
        </View>
      )}
      {rows.map(renderRow)}
    </View>
  );
}

export function AssistantSpacePageDrawerSection({
  session,
  space,
  onOpenPage,
}: {
  readonly session: AssistantSession;
  readonly space: AssistantSpace;
  readonly onOpenPage: () => void;
}) {
  const canUpdate = useAtomValue(
    projectEnvironment.pavraUpdateSpacePage.permissionAtom(session.threadRef.environmentId),
  );
  if (!canUpdate) return null;
  return (
    <SpacePageDrawerCard
      key={`${session.threadRef.environmentId}:${session.threadRef.threadId}:${space.id}`}
      session={session}
      space={space}
      onOpenPage={onOpenPage}
    />
  );
}

function SpacePageDrawerCard({
  session,
  space,
  onOpenPage,
}: {
  readonly session: AssistantSession;
  readonly space: AssistantSpace;
  readonly onOpenPage: () => void;
}) {
  const messages = useMessages();
  const copy = pavraWorkspaceCopy(messages);
  const jCopy = pavraJournalCopy(messages);
  const theme = usePersonalChatTheme();
  const pageAtom = projectEnvironment.pavraSpacePageAtom(session.threadRef, space.id);
  const state = useAtomValue(pageAtom);
  const retry = useAtomRefresh(pageAtom);
  const mutation = useSpacePageMutation(session, space.id);
  const page = resolveActiveSpacePage(
    state._tag === "Success" ? state.value : null,
    mutation.pendingReturn,
    space.id,
  );
  const spaceAppThreadRef = resolveSpaceAppThreadRef(session, page?.editorThreadId);
  const interactiveEnabled = session.interactiveSpacesSupported === true;
  const appAtom = interactiveEnabled
    ? projectEnvironment.pavraSpaceAppAtom(spaceAppThreadRef, space.id)
    : IDLE_SPACE_APP_ATOM;
  const appState = useAtomValue(appAtom);
  const spaceApp =
    interactiveEnabled && appState._tag === "Success" && appState.value.spaceId === space.id
      ? appState.value
      : null;
  const currentApp = spaceApp?.mode === "interactive" ? (spaceApp.versions[0] ?? null) : null;
  const hasAppProposal = spaceApp?.proposal != null;
  const pCopy = pavraProactiveCopy(messages);
  const [openError, setOpenError] = useState(false);

  const current = page?.versions[0] ?? null;
  const previewRows = current ? pageRows(current.content).slice(0, 3) : [];

  const openEditor = async () => {
    if (!page) return;
    setOpenError(false);
    const result = await mutation.run("openEditor", page.revision, { action: "openEditor" });
    if (result.status === "ok") {
      const editorThreadId = resolveOpenEditorThreadId(result.page, space.id);
      if (editorThreadId) session.openChat(editorThreadId);
      else setOpenError(true);
    } else if (result.status === "failed") {
      setOpenError(true);
    }
  };

  return (
    <View className="mt-3 gap-2 border-t border-border-subtle px-2 pt-3">
      <View className="flex-row items-center justify-between gap-2 px-1">
        <View className="min-w-0 flex-1 flex-row items-center gap-2">
          <SymbolView
            name={currentApp ? "square.grid.2x2" : "doc.text"}
            size={16}
            tintColorClassName={currentApp ? "accent-primary-text" : "accent-foreground-muted"}
          />
          <Text numberOfLines={1} className="shrink font-t3-medium text-sm text-foreground-muted">
            {currentApp ? pCopy.spaceInteractiveTitle : jCopy.page}
          </Text>
        </View>
        {page?.proposal || hasAppProposal ? (
          <View className="rounded-full px-2 py-0.5" style={{ backgroundColor: theme.controlFill }}>
            <Text className="text-xs font-t3-medium text-primary-text">
              {hasAppProposal ? pCopy.spaceAppProposalTitle : jCopy.proposal}
            </Text>
          </View>
        ) : null}
      </View>

      {state._tag === "Failure" ? (
        <View className="flex-row items-center gap-2 px-1">
          <Text accessibilityRole="alert" className="min-w-0 flex-1 text-xs text-danger-foreground">
            {copy.loadError}
          </Text>
          <Button size="compact" label={copy.reload} onPress={retry} />
        </View>
      ) : state._tag === "Initial" ? (
        <View className="py-2">
          <AppActivityIndicator />
        </View>
      ) : page ? (
        <View
          className="gap-2.5 rounded-2xl border p-3"
          style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={jCopy.page}
            onPress={() => {
              Keyboard.dismiss();
              onOpenPage();
            }}
            className="gap-1 active:opacity-60"
          >
            {currentApp ? (
              <Text numberOfLines={2} className="text-sm text-foreground-secondary">
                {currentApp.summary ?? pCopy.spaceInteractiveTitle}
              </Text>
            ) : previewRows.length > 0 ? (
              previewRows.map((row) => (
                <Text
                  key={row.index}
                  numberOfLines={1}
                  className={cn(
                    row.type === "heading" ? "font-t3-semibold text-sm" : "text-sm",
                    row.type === "check" && row.checked
                      ? "text-foreground-muted line-through"
                      : row.type === "heading"
                        ? "text-foreground"
                        : "text-foreground-secondary",
                  )}
                >
                  {row.type === "bullet" ? `• ${row.text}` : row.text}
                </Text>
              ))
            ) : (
              <Text className="text-xs leading-relaxed text-foreground-muted">
                {jCopy.pageHint}
              </Text>
            )}
          </Pressable>

          {openError ? (
            <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
              {copy.saveError}
            </Text>
          ) : null}

          <View className="flex-row flex-wrap items-center gap-2">
            <Button
              size="compact"
              tone="contrast"
              icon={
                currentApp
                  ? "square.grid.2x2"
                  : shouldShowSpaceDrawerPreview({
                        hasMarkdownVersion: current !== null,
                        hasInteractiveApp: false,
                        hasMarkdownProposal: page.proposal !== null,
                        hasAppProposal,
                      })
                    ? "doc.text"
                    : "pencil"
              }
              label={
                shouldShowSpaceDrawerPreview({
                  hasMarkdownVersion: current !== null,
                  hasInteractiveApp: currentApp !== null,
                  hasMarkdownProposal: page.proposal !== null,
                  hasAppProposal,
                })
                  ? jCopy.preview
                  : jCopy.edit
              }
              disabled={mutation.busy}
              onPress={() => {
                Keyboard.dismiss();
                onOpenPage();
              }}
            />
            <Button
              size="compact"
              tone="secondary"
              icon={page.editorArchived ? "archivebox" : "bubble.left"}
              label={page.editorArchived ? jCopy.archivedEditor : jCopy.editor}
              loading={mutation.busyKey === "openEditor"}
              disabled={mutation.busy}
              onPress={() => void openEditor()}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

export function AssistantSpacePageSheet({
  session,
  space,
  onClose,
}: {
  readonly session: AssistantSession;
  readonly space: AssistantSpace;
  readonly onClose: () => void;
}) {
  const canUpdate = useAtomValue(
    projectEnvironment.pavraUpdateSpacePage.permissionAtom(session.threadRef.environmentId),
  );
  if (!canUpdate) return null;
  return (
    <SpacePageSheetInner
      key={`${session.threadRef.environmentId}:${session.threadRef.threadId}:${space.id}`}
      session={session}
      space={space}
      onClose={onClose}
    />
  );
}

type FailedSpaceAction = {
  readonly key: string;
  readonly revision: string;
  readonly change: PavraSpacePageChange;
  readonly sectionEditPrompt?: string;
};

function SpacePageSheetInner({
  session,
  space,
  onClose,
}: {
  readonly session: AssistantSession;
  readonly space: AssistantSpace;
  readonly onClose: () => void;
}) {
  const messages = useMessages();
  const copy = pavraWorkspaceCopy(messages);
  const jCopy = pavraJournalCopy(messages);
  const pCopy = pavraProactiveCopy(messages);
  const taskCopy = pavraTaskCopy(messages);
  const theme = usePersonalChatTheme();
  const format = useMessageTimeFormatter();
  const pageAtom = projectEnvironment.pavraSpacePageAtom(session.threadRef, space.id);
  const state = useAtomValue(pageAtom);
  const retry = useAtomRefresh(pageAtom);
  const mutation = useSpacePageMutation(session, space.id);
  const page = resolveActiveSpacePage(
    state._tag === "Success" ? state.value : null,
    mutation.pendingReturn,
    space.id,
  );
  const spaceAppThreadRef = resolveSpaceAppThreadRef(session, page?.editorThreadId);
  const interactiveEnabled = session.interactiveSpacesSupported === true;
  const canUpdateSpaceApp = useAtomValue(
    projectEnvironment.pavraUpdateSpaceApp.permissionAtom(spaceAppThreadRef.environmentId),
  );
  const appAtom = interactiveEnabled
    ? projectEnvironment.pavraSpaceAppAtom(spaceAppThreadRef, space.id)
    : IDLE_SPACE_APP_ATOM;
  const appState = useAtomValue(appAtom);
  const updateSpaceApp = useAtomCommand(projectEnvironment.pavraUpdateSpaceApp, {
    reportFailure: false,
  });
  const getSpaceContext = useAtomCommand(projectEnvironment.pavraGetSpaceContext, {
    reportFailure: false,
  });
  const [settledApp, setSettledApp] = useState<{
    readonly fromRevision: string | null;
    readonly app: PavraSpaceAppSnapshot;
  } | null>(null);
  const [appBusy, setAppBusy] = useState(false);
  const [previewAppVersion, setPreviewAppVersion] = useState<number | null>(null);
  const streamApp =
    interactiveEnabled && appState._tag === "Success" && appState.value.spaceId === space.id
      ? appState.value
      : null;
  const spaceApp =
    settledApp !== null &&
    settledApp.app.spaceId === space.id &&
    (streamApp === null || streamApp.revision === settledApp.fromRevision)
      ? settledApp.app
      : streamApp;
  const currentApp = spaceApp?.mode === "interactive" ? (spaceApp.versions[0] ?? null) : null;

  const submitAppChange = async (
    change: PavraSpaceAppChange,
    revision?: string,
  ): Promise<PavraSpaceAppSnapshot | null> => {
    if (!interactiveEnabled || !canUpdateSpaceApp) return null;
    const isStateMutation = change.action === "setState" || change.action === "patchState";
    if (!isStateMutation) setAppBusy(true);
    const previousRevision = streamApp?.revision ?? null;
    const outcome = await updateSpaceApp({
      environmentId: spaceAppThreadRef.environmentId,
      input: {
        threadId: spaceAppThreadRef.threadId,
        spaceId: space.id,
        ...(revision !== undefined ? { revision } : {}),
        change,
      },
    });
    if (!isStateMutation) setAppBusy(false);
    if (outcome._tag === "Success" && outcome.value.spaceId === space.id) {
      setSettledApp({ fromRevision: previousRevision, app: outcome.value });
      return outcome.value;
    }
    if (!isStateMutation) Dialog.alert(copy.saveError);
    return null;
  };

  const fetchLiveContext = async (): Promise<PavraSpaceHostContext> => {
    const outcome = await getSpaceContext({
      environmentId: spaceAppThreadRef.environmentId,
      input: { threadId: spaceAppThreadRef.threadId, spaceId: space.id },
    });
    if (outcome._tag === "Success") return outcome.value;
    if (spaceApp) return spaceApp.context;
    throw new Error("Could not load space context.");
  };

  const handleInteractiveRequestEdit = (hint: string, details?: string) => {
    if (!page || mutation.busy) return;
    const prompt = details
      ? `${pCopy.spaceRequestEditPrefix} (${space.title}): ${hint}\n\n${details}`
      : `${pCopy.spaceRequestEditPrefix} (${space.title}): ${hint}`;
    if (page.editorThreadId && !page.editorArchived) {
      deliverSectionEditPrompt(page.editorThreadId, prompt);
      return;
    }
    void openEditorWithPrompt(prompt);
  };
  const hasMemoryPermission = useAtomValue(
    projectEnvironment.pavraMemoryCommand.permissionAtom(session.threadRef.environmentId),
  );
  const canExportHtml =
    session.museSupported === true && session.memorySupported === true && hasMemoryPermission;
  const runMemoryCommand = useAtomCommand(projectEnvironment.pavraMemoryCommand, {
    reportFailure: false,
  });
  const [exportingHtml, setExportingHtml] = useState(false);
  const [draft, setDraft] = useState<SpacePageDraft | null>(null);
  const [draftFailed, setDraftFailed] = useState(false);
  const [previewVersion, setPreviewVersion] = useState<number | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<RestoreVersionConfirmation | null>(null);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const [failedAction, setFailedAction] = useState<FailedSpaceAction | null>(null);

  const current = page?.versions[0] ?? null;
  const draftEval = draft && page ? evaluateSpacePageDraft(draft, page) : null;
  const inspectedVersion =
    page && previewVersion !== null
      ? (page.versions.find((entry) => entry.version === previewVersion) ?? null)
      : null;
  const restoreEval =
    confirmRestore && page ? canConfirmSpacePageRestore(confirmRestore, page) : null;
  const failedConflict =
    failedAction !== null && page !== null && page.revision !== failedAction.revision;

  const runAction = async (key: string, revision: string, change: PavraSpacePageChange) => {
    setFailedAction(null);
    const result = await mutation.run(key, revision, change);
    if (result.status === "failed") setFailedAction({ key, revision, change });
    return result;
  };

  const exportHtml = async () => {
    if (
      !canExportSpaceHtml({
        canExportHtml,
        hasMarkdownVersion: current !== null,
        hasInteractiveApp: currentApp !== null,
        exportingHtml,
      })
    ) {
      return;
    }
    setExportingHtml(true);
    const ok = await exportSpaceHtmlDocument({
      runMemoryCommand,
      environmentId: session.threadRef.environmentId,
      threadId: session.threadRef.threadId,
      spaceId: space.id,
    });
    if (!ok) Dialog.alert(copy.loadError);
    setExportingHtml(false);
  };

  const deliverSectionEditPrompt = (targetThreadId: ThreadId, prompt: string) => {
    const draftKey = scopedThreadKey(session.threadRef.environmentId, targetThreadId);
    const existing = getComposerDraftSnapshot(draftKey).text;
    if (existing.trim().length > 0) {
      Dialog.alert(pCopy.editSectionDraftTitle, pCopy.editSectionDraftMessage, [
        {
          text: pCopy.appendToDraft,
          onPress: () => {
            appendComposerDraftText(draftKey, `\n\n${prompt}`);
            onClose();
            session.openChat(targetThreadId);
          },
        },
        {
          text: pCopy.replaceDraft,
          style: "destructive",
          onPress: () => {
            setComposerDraftText(draftKey, prompt);
            onClose();
            session.openChat(targetThreadId);
          },
        },
        {
          text: copy.cancel,
          style: "cancel",
        },
      ]);
      return;
    }
    setComposerDraftText(draftKey, prompt);
    onClose();
    session.openChat(targetThreadId);
  };

  const openEditorWithPrompt = async (sectionEditPrompt?: string) => {
    if (!page) return;
    setFailedAction(null);
    const result = await mutation.run("openEditor", page.revision, { action: "openEditor" });
    if (result.status === "ok") {
      const editorThreadId = resolveOpenEditorThreadId(result.page, space.id);
      if (editorThreadId) {
        if (sectionEditPrompt !== undefined) {
          deliverSectionEditPrompt(editorThreadId, sectionEditPrompt);
        } else {
          onClose();
          session.openChat(editorThreadId);
        }
      } else {
        setFailedAction({
          key: "openEditor",
          revision: page.revision,
          change: { action: "openEditor" },
          ...(sectionEditPrompt !== undefined ? { sectionEditPrompt } : {}),
        });
      }
    } else if (result.status === "failed") {
      setFailedAction({
        key: "openEditor",
        revision: page.revision,
        change: { action: "openEditor" },
        ...(sectionEditPrompt !== undefined ? { sectionEditPrompt } : {}),
      });
    }
  };

  const openEditor = () => openEditorWithPrompt();

  const startEdit = (initialContent: string) => {
    if (!page) return;
    setDraftFailed(false);
    setFailedAction(null);
    setConfirmRestore(null);
    setPreviewVersion(null);
    setDraft({
      baseRevision: page.revision,
      content: initialContent,
      previewing: false,
    });
  };

  const saveDraft = async () => {
    if (!draft || !draftEval?.canSave || !draftEval.normalized) return;
    setDraftFailed(false);
    const result = await mutation.run("publish", draft.baseRevision, {
      action: "publish",
      content: draftEval.normalized,
    });
    if (result.status === "ok") setDraft(null);
    else if (result.status === "failed") setDraftFailed(true);
  };

  const toggleCheck = (rowIndex: number) => {
    if (!page) return;
    const toggled = toggleSpacePageChecklist(page, rowIndex);
    if (!toggled) return;
    void runAction(`check:${rowIndex}`, toggled.revision, {
      action: "toggle",
      row: rowIndex,
    });
  };

  const acceptProposal = () => {
    if (!page?.proposal) return;
    void runAction("acceptProposal", page.revision, {
      action: "publish",
      content: page.proposal.content,
    });
  };

  const dismissProposal = () => {
    if (!page?.proposal) return;
    void runAction("dismissProposal", page.revision, { action: "dismissProposal" });
  };

  const submitRestore = async () => {
    if (!confirmRestore || !restoreEval?.allowed) return;
    setRestoreFailed(false);
    const result = await mutation.run("restore", confirmRestore.baseRevision, {
      action: "restore",
      version: confirmRestore.version,
    });
    if (result.status === "ok") {
      setConfirmRestore(null);
      setPreviewVersion(null);
    } else if (result.status === "failed") {
      setRestoreFailed(true);
    }
  };

  return (
    <Sheet title={jCopy.page} dismissDisabled={mutation.busy} onClose={onClose}>
      <SheetScrollView
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={{ paddingHorizontal: 18, paddingTop: 14, gap: 16 }}
      >
        <View className="flex-row flex-wrap items-center gap-2">
          <Text className="min-w-0 shrink font-t3-semibold text-lg">{space.title}</Text>
          <View
            className="rounded-full px-2.5 py-0.5"
            style={{ backgroundColor: theme.controlFill }}
          >
            <Text className="text-xs text-foreground-secondary">
              {currentApp ? pCopy.spaceModeInteractive : jCopy.privatePage}
            </Text>
          </View>
          {currentApp ? (
            <Text className="text-xs text-foreground-muted tabular-nums">
              {jCopy.version} {currentApp.version}
            </Text>
          ) : current ? (
            <Text className="text-xs text-foreground-muted tabular-nums">
              {jCopy.version} {current.version}
            </Text>
          ) : null}
        </View>

        {state._tag === "Failure" ? (
          <View className="flex-row items-center gap-2 rounded-2xl border border-border-subtle px-3 py-2">
            <Text
              accessibilityRole="alert"
              className="min-w-0 flex-1 text-sm text-danger-foreground"
            >
              {copy.loadError}
            </Text>
            <Button size="compact" label={copy.reload} onPress={retry} />
          </View>
        ) : state._tag === "Initial" ? (
          <View className="items-center py-8">
            <AppActivityIndicator />
          </View>
        ) : page ? (
          <>
            {failedAction ? (
              <View className="gap-2">
                <Notice
                  tone="danger"
                  icon="exclamationmark.triangle"
                  message={failedConflict ? jCopy.conflict : copy.saveError}
                  onDismiss={() => setFailedAction(null)}
                />
                {!failedConflict ? (
                  <Button
                    size="compact"
                    label={taskCopy.retry}
                    disabled={mutation.busy}
                    loading={mutation.busyKey === failedAction.key}
                    onPress={() => {
                      if (failedAction.key === "openEditor") {
                        void openEditorWithPrompt(failedAction.sectionEditPrompt);
                        return;
                      }
                      void runAction(failedAction.key, failedAction.revision, failedAction.change);
                    }}
                  />
                ) : null}
              </View>
            ) : null}

            <View className="flex-row flex-wrap items-center gap-2">
              {!draft && !currentApp ? (
                <Button
                  size="compact"
                  tone="contrast"
                  icon="pencil"
                  label={jCopy.edit}
                  disabled={mutation.busy || appBusy}
                  onPress={() => startEdit(current?.content ?? "")}
                />
              ) : null}
              <Button
                size="compact"
                tone="secondary"
                icon={page.editorArchived ? "archivebox" : "bubble.left"}
                label={
                  page.editorArchived
                    ? jCopy.archivedEditor
                    : currentApp
                      ? pCopy.spaceEditInChat
                      : session.museSupported === true
                        ? pCopy.spaceChangeSomething
                        : jCopy.editor
                }
                loading={mutation.busyKey === "openEditor"}
                disabled={mutation.busy || appBusy}
                onPress={() => void openEditor()}
              />
              {canExportHtml && (current || currentApp) && !draft ? (
                <Button
                  size="compact"
                  tone="secondary"
                  icon="tray.and.arrow.down"
                  label={pCopy.spaceDownloadHtml}
                  loading={exportingHtml}
                  disabled={mutation.busy || appBusy || exportingHtml}
                  onPress={() => void exportHtml()}
                />
              ) : null}
              {canUpdateSpaceApp && currentApp && spaceApp && !draft ? (
                <Button
                  size="compact"
                  tone="text"
                  label={pCopy.spaceSwitchToMarkdown}
                  disabled={mutation.busy || appBusy}
                  onPress={() => {
                    Dialog.alert(pCopy.spaceSwitchToMarkdown, pCopy.spaceSwitchToMarkdownHint, [
                      { text: copy.cancel, style: "cancel" },
                      {
                        text: pCopy.spaceSwitchToMarkdown,
                        style: "destructive",
                        onPress: () =>
                          void submitAppChange({ action: "clearApp" }, spaceApp.revision),
                      },
                    ]);
                  }}
                />
              ) : null}
            </View>

            {draft && draftEval ? (
              <View className="gap-3">
                <View
                  className="flex-row rounded-full p-1"
                  style={{ backgroundColor: theme.controlFill }}
                >
                  {[false, true].map((previewing) => (
                    <Pressable
                      key={String(previewing)}
                      accessibilityRole="tab"
                      accessibilityState={{ selected: draft.previewing === previewing }}
                      onPress={() => setDraft({ ...draft, previewing })}
                      className="min-h-11 flex-1 items-center justify-center rounded-full active:opacity-60"
                      style={{
                        backgroundColor:
                          draft.previewing === previewing ? theme.userBubble : "transparent",
                      }}
                    >
                      <Text
                        className={cn(
                          "text-sm",
                          draft.previewing === previewing
                            ? "font-t3-semibold"
                            : "text-foreground-secondary",
                        )}
                      >
                        {previewing ? jCopy.preview : jCopy.edit}
                      </Text>
                    </Pressable>
                  ))}
                </View>

                {draft.previewing ? (
                  <View
                    className="gap-2 rounded-2xl border p-4"
                    style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
                  >
                    {draftEval.normalized ? (
                      <PageContentRows
                        content={draft.content}
                        interactive
                        disabled={mutation.busy}
                        onToggleCheck={(index) =>
                          setDraft({ ...draft, content: togglePageRow(draft.content, index) })
                        }
                      />
                    ) : (
                      <Text className="text-sm text-foreground-muted">{jCopy.pageHint}</Text>
                    )}
                  </View>
                ) : (
                  <View className="gap-1.5">
                    <AppTextInput
                      accessibilityLabel={jCopy.page}
                      placeholder={jCopy.pageFormat}
                      value={draft.content}
                      multiline
                      maxLength={PAVRA_PAGE_CHARS}
                      textAlignVertical="top"
                      className="min-h-44"
                      editable={!mutation.busy}
                      onChangeText={(content) => {
                        setDraftFailed(false);
                        setDraft({ ...draft, content });
                      }}
                    />
                    <View className="flex-row items-center justify-between gap-2">
                      <Text className="min-w-0 flex-1 text-xs text-foreground-muted">
                        {jCopy.pageFormat}
                      </Text>
                      <Text className="text-xs text-foreground-muted tabular-nums">
                        {draft.content.trim().length}/{PAVRA_PAGE_CHARS}
                      </Text>
                    </View>
                  </View>
                )}

                {!mutation.busy && draftEval.conflict ? (
                  <View className="flex-row items-center gap-2">
                    <Button
                      size="compact"
                      label={copy.reload}
                      onPress={() => {
                        setDraftFailed(false);
                        setDraft({
                          baseRevision: page.revision,
                          content: current?.content ?? "",
                          previewing: false,
                        });
                      }}
                    />
                    <Text
                      accessibilityRole="alert"
                      className="min-w-0 flex-1 text-sm text-danger-foreground"
                    >
                      {jCopy.conflict}
                    </Text>
                  </View>
                ) : null}

                {!mutation.busy && !draftEval.conflict && draftFailed ? (
                  <Notice tone="danger" icon="exclamationmark.triangle" message={copy.saveError} />
                ) : null}

                <View className="flex-row flex-wrap justify-end gap-2">
                  <Button
                    label={copy.cancel}
                    disabled={mutation.busy}
                    onPress={() => {
                      setDraftFailed(false);
                      setDraft(null);
                    }}
                  />
                  <Button
                    tone="contrast"
                    label={jCopy.savePage}
                    loading={mutation.busyKey === "publish"}
                    disabled={mutation.busy || !draftEval.canSave}
                    onPress={() => void saveDraft()}
                  />
                </View>
              </View>
            ) : (
              <>
                {spaceApp?.proposal ? (
                  <View
                    className="gap-3 rounded-2xl border p-4"
                    style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
                  >
                    <View className="flex-row flex-wrap items-baseline justify-between gap-2">
                      <Text accessibilityRole="header" className="font-t3-semibold text-base">
                        {pCopy.spaceAppProposalTitle}
                      </Text>
                      <Text className="text-xs text-foreground-muted tabular-nums">
                        {format(spaceApp.proposal.updatedAt)}
                      </Text>
                    </View>
                    {spaceApp.proposal.summary ? (
                      <Text className="text-xs text-foreground-secondary">
                        {spaceApp.proposal.summary}
                      </Text>
                    ) : null}
                    <InteractiveSpaceWebView
                      title={`${space.title} (${pCopy.spaceAppPreviewLabel})`}
                      html={spaceApp.proposal.html}
                      state={spaceApp.state}
                      context={spaceApp.context}
                      readOnly
                    />
                    {canUpdateSpaceApp ? (
                      <View className="flex-row flex-wrap items-center gap-2">
                        <Button
                          size="compact"
                          tone="contrast"
                          label={pCopy.spacePublishApp}
                          disabled={mutation.busy || appBusy}
                          onPress={() => {
                            if (!spaceApp.proposal) return;
                            void submitAppChange(
                              {
                                action: "publishApp",
                                html: spaceApp.proposal.html,
                                ...(spaceApp.proposal.summary
                                  ? { summary: spaceApp.proposal.summary }
                                  : {}),
                              },
                              spaceApp.revision,
                            );
                          }}
                        />
                        <Button
                          size="compact"
                          tone="text"
                          label={jCopy.dismiss}
                          disabled={mutation.busy || appBusy}
                          onPress={() =>
                            void submitAppChange(
                              { action: "dismissAppProposal" },
                              spaceApp.revision,
                            )
                          }
                        />
                      </View>
                    ) : null}
                  </View>
                ) : null}

                {page.proposal ? (
                  <View
                    className="gap-3 rounded-2xl border p-4"
                    style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
                  >
                    <View className="flex-row flex-wrap items-baseline justify-between gap-2">
                      <Text accessibilityRole="header" className="font-t3-semibold text-base">
                        {session.museSupported === true ? pCopy.spaceProposalBadge : jCopy.proposal}
                      </Text>
                      <Text className="text-xs text-foreground-muted tabular-nums">
                        {format(page.proposal.updatedAt)}
                      </Text>
                    </View>
                    <PageContentRows content={page.proposal.content} interactive={false} />
                    <View className="flex-row flex-wrap items-center gap-2">
                      <Button
                        size="compact"
                        tone="contrast"
                        label={jCopy.savePage}
                        loading={mutation.busyKey === "acceptProposal"}
                        disabled={mutation.busy}
                        onPress={acceptProposal}
                      />
                      <Button
                        size="compact"
                        tone="secondary"
                        label={jCopy.edit}
                        disabled={mutation.busy}
                        onPress={() => startEdit(page.proposal?.content ?? "")}
                      />
                      <Button
                        size="compact"
                        tone="text"
                        label={jCopy.dismiss}
                        loading={mutation.busyKey === "dismissProposal"}
                        disabled={mutation.busy}
                        onPress={dismissProposal}
                      />
                    </View>
                  </View>
                ) : null}

                {currentApp && spaceApp ? (
                  <>
                    <View className="gap-2 border-t border-border-subtle pt-4">
                      <View className="flex-row flex-wrap items-baseline justify-between gap-2">
                        <Text className="text-xs font-t3-medium text-primary-text">
                          {pCopy.spaceModeInteractive} · {jCopy.version} {currentApp.version}
                        </Text>
                        <Text className="text-xs text-foreground-muted tabular-nums">
                          {format(currentApp.updatedAt)}
                        </Text>
                      </View>
                      <InteractiveSpaceWebView
                        title={space.title}
                        html={currentApp.html}
                        state={spaceApp.state}
                        context={spaceApp.context}
                        readOnly={!canUpdateSpaceApp}
                        onGetContext={fetchLiveContext}
                        onSetState={async (nextState) => {
                          const res = await submitAppChange({
                            action: "setState",
                            state: nextState,
                          });
                          if (!res) throw new Error("Could not save state.");
                          return res.state;
                        }}
                        onPatchState={async (patch) => {
                          const res = await submitAppChange({ action: "patchState", patch });
                          if (!res) throw new Error("Could not update state.");
                          return res.state;
                        }}
                        onRequestEdit={handleInteractiveRequestEdit}
                      />
                    </View>

                    {spaceApp.versions.length > 0 ? (
                      <View className="gap-2 border-t border-border-subtle pt-4">
                        <View className="flex-row items-center gap-2">
                          <Text accessibilityRole="header" className="font-t3-semibold text-base">
                            {pCopy.spaceAppVersionsTitle}
                          </Text>
                          <Text className="text-xs text-foreground-muted tabular-nums">
                            {spaceApp.versions.length}
                          </Text>
                        </View>
                        {spaceApp.versions.map((entry, index) => {
                          const selected = previewAppVersion === entry.version;
                          const isCurrent = index === 0;
                          return (
                            <View
                              key={entry.version}
                              className="gap-2 rounded-2xl border p-3"
                              style={{
                                backgroundColor: selected ? theme.controlFill : "transparent",
                                borderColor: theme.controlBorder,
                              }}
                            >
                              <Pressable
                                accessibilityRole="button"
                                accessibilityState={{ expanded: selected }}
                                onPress={() =>
                                  setPreviewAppVersion(selected ? null : entry.version)
                                }
                                className="min-h-10 flex-row items-center justify-between gap-2 active:opacity-60"
                              >
                                <View className="min-w-0 flex-1 gap-0.5">
                                  <View className="flex-row flex-wrap items-center gap-2">
                                    <Text className="font-t3-medium text-sm">
                                      {jCopy.version} {entry.version}
                                    </Text>
                                    {isCurrent ? (
                                      <Text className="text-xs text-primary-text">
                                        {jCopy.current}
                                      </Text>
                                    ) : null}
                                  </View>
                                  <Text className="text-xs text-foreground-muted tabular-nums">
                                    {format(entry.updatedAt)}
                                  </Text>
                                </View>
                                <SymbolView
                                  name={selected ? "chevron.up" : "chevron.down"}
                                  size={13}
                                  tintColorClassName="accent-foreground-muted"
                                />
                              </Pressable>
                              {selected ? (
                                <View className="gap-3 border-t border-border-subtle pt-3">
                                  <InteractiveSpaceWebView
                                    title={`${space.title} v${entry.version}`}
                                    html={entry.html}
                                    state={spaceApp.state}
                                    context={spaceApp.context}
                                    readOnly
                                  />
                                  {canUpdateSpaceApp && !isCurrent ? (
                                    <Button
                                      size="compact"
                                      tone="secondary"
                                      icon="arrow.uturn.backward"
                                      label={jCopy.restore}
                                      disabled={mutation.busy || appBusy}
                                      onPress={() => {
                                        Dialog.alert(jCopy.restore, pCopy.spaceAppRestoreHint, [
                                          { text: copy.cancel, style: "cancel" },
                                          {
                                            text: jCopy.restore,
                                            onPress: () =>
                                              void submitAppChange(
                                                { action: "restoreApp", version: entry.version },
                                                spaceApp.revision,
                                              ),
                                          },
                                        ]);
                                      }}
                                    />
                                  ) : null}
                                </View>
                              ) : null}
                            </View>
                          );
                        })}
                      </View>
                    ) : null}
                  </>
                ) : current ? (
                  <View className="gap-2 border-t border-border-subtle pt-4">
                    <View className="flex-row flex-wrap items-baseline justify-between gap-2">
                      <Text className="text-xs font-t3-medium text-foreground-muted">
                        {jCopy.current}
                      </Text>
                      <Text className="text-xs text-foreground-muted tabular-nums">
                        {format(current.updatedAt)}
                      </Text>
                    </View>
                    <PageContentRows
                      content={current.content}
                      interactive
                      disabled={mutation.busy}
                      onToggleCheck={toggleCheck}
                      onEditSection={(section) => {
                        if (!page || mutation.busy) return;
                        const prompt = buildSpaceSectionEditPrompt({
                          spaceTitle: space.title,
                          section,
                          promptTemplate: {
                            withHeading: (spaceTitle, heading, snippet) =>
                              `${pCopy.editSectionPromptPrefix} (${spaceTitle} / ${heading}):\n${snippet ? `> ${snippet}\n\n` : "\n"}${pCopy.editSectionPromptAsk} `,
                            withoutHeading: (spaceTitle, snippet) =>
                              `${pCopy.editSectionPromptPrefix} (${spaceTitle}):\n${snippet ? `> ${snippet}\n\n` : "\n"}${pCopy.editSectionPromptAsk} `,
                          },
                        });
                        if (page.editorThreadId && !page.editorArchived) {
                          deliverSectionEditPrompt(page.editorThreadId, prompt);
                          return;
                        }
                        void openEditorWithPrompt(prompt);
                      }}
                    />
                  </View>
                ) : (
                  <Text className="py-3 text-base leading-relaxed text-foreground-muted">
                    {jCopy.pageHint}
                  </Text>
                )}

                {page.versions.length > 0 ? (
                  <View className="gap-2 border-t border-border-subtle pt-4">
                    <View className="flex-row items-center gap-2">
                      <Text accessibilityRole="header" className="font-t3-semibold text-base">
                        {jCopy.history}
                      </Text>
                      <Text className="text-xs text-foreground-muted tabular-nums">
                        {page.versions.length}
                      </Text>
                    </View>
                    {page.versions.map((entry, index) => {
                      const selected = inspectedVersion?.version === entry.version;
                      const isCurrent = index === 0;
                      return (
                        <View
                          key={entry.version}
                          className="gap-2 rounded-2xl border p-3"
                          style={{
                            backgroundColor: selected ? theme.controlFill : "transparent",
                            borderColor: theme.controlBorder,
                          }}
                        >
                          <Pressable
                            accessibilityRole="button"
                            accessibilityState={{ expanded: selected }}
                            onPress={() => {
                              setConfirmRestore(null);
                              setRestoreFailed(false);
                              setPreviewVersion(selected ? null : entry.version);
                            }}
                            className="min-h-10 flex-row items-center justify-between gap-2 active:opacity-60"
                          >
                            <View className="min-w-0 flex-1 gap-0.5">
                              <View className="flex-row flex-wrap items-center gap-2">
                                <Text className="font-t3-medium text-sm">
                                  {jCopy.version} {entry.version}
                                </Text>
                                {isCurrent ? (
                                  <Text className="text-xs text-primary-text">{jCopy.current}</Text>
                                ) : null}
                                {entry.restoredFrom !== null ? (
                                  <Text className="text-xs text-foreground-muted tabular-nums">
                                    ← {jCopy.version} {entry.restoredFrom}
                                  </Text>
                                ) : null}
                              </View>
                              <Text className="text-xs text-foreground-muted tabular-nums">
                                {format(entry.updatedAt)}
                              </Text>
                            </View>
                            <SymbolView
                              name={selected ? "chevron.up" : "chevron.down"}
                              size={13}
                              tintColorClassName="accent-foreground-muted"
                            />
                          </Pressable>

                          {selected ? (
                            <View className="gap-3 border-t border-border-subtle pt-3">
                              <PageContentRows content={entry.content} interactive={false} />
                              {!isCurrent ? (
                                confirmRestore?.version === entry.version && restoreEval ? (
                                  <View className="gap-2 border-t border-border-subtle pt-3">
                                    <Text className="text-sm leading-relaxed text-foreground-secondary">
                                      {jCopy.restoreHint}
                                    </Text>
                                    {restoreEval.conflict ? (
                                      <Text
                                        accessibilityRole="alert"
                                        className="text-xs text-danger-foreground"
                                      >
                                        {jCopy.conflict}
                                      </Text>
                                    ) : restoreFailed ? (
                                      <Text
                                        accessibilityRole="alert"
                                        className="text-xs text-danger-foreground"
                                      >
                                        {copy.saveError}
                                      </Text>
                                    ) : null}
                                    <View className="flex-row flex-wrap justify-end gap-2">
                                      <Button
                                        size="compact"
                                        label={copy.cancel}
                                        disabled={mutation.busy}
                                        onPress={() => {
                                          setRestoreFailed(false);
                                          setConfirmRestore(null);
                                        }}
                                      />
                                      <Button
                                        size="compact"
                                        tone="contrast"
                                        label={jCopy.restore}
                                        loading={mutation.busyKey === "restore"}
                                        disabled={mutation.busy || !restoreEval.allowed}
                                        onPress={() => void submitRestore()}
                                      />
                                    </View>
                                  </View>
                                ) : (
                                  <Button
                                    size="compact"
                                    tone="secondary"
                                    icon="arrow.uturn.backward"
                                    label={jCopy.restore}
                                    disabled={mutation.busy}
                                    onPress={() => {
                                      setRestoreFailed(false);
                                      setConfirmRestore({
                                        version: entry.version,
                                        baseRevision: page.revision,
                                      });
                                    }}
                                  />
                                )
                              ) : null}
                            </View>
                          ) : null}
                        </View>
                      );
                    })}
                  </View>
                ) : null}
              </>
            )}
          </>
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}
