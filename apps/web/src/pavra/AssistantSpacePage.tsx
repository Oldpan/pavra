import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveActiveSpacePage,
  resolveOpenEditorThreadId,
  type PendingSpacePageReturn,
} from "@t3tools/client-runtime/pavra/journal";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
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
import type { TimestampFormat } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  DownloadIcon,
  FileDiffIcon,
  FileTextIcon,
  HistoryIcon,
  InfoIcon,
  LayoutGridIcon,
  MessageCircleIcon,
  MonitorIcon,
  PencilIcon,
  RotateCcwIcon,
  SmartphoneIcon,
} from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { InteractiveSpaceFrame } from "./InteractiveSpaceFrame";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { CheckboxMark } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";

export function hasSpacePageConflict(baseRevision: string, currentRevision: string): boolean {
  return baseRevision !== currentRevision;
}

export function canSaveSpacePageDraft(draft: string): boolean {
  const trimmed = draft.trim();
  return trimmed.length > 0 && trimmed.length <= PAVRA_PAGE_CHARS && !trimmed.includes("\u0000");
}

export function toggleDraftChecklist(content: string, rowIndex: number): string {
  return togglePageRow(content, rowIndex);
}

/**
 * Pure declarative plain-text renderer. Never interprets HTML or links.
 */
export function SpacePagePreview({
  content,
  maxRows,
  disabled = false,
  onToggleCheck,
  onEditSection,
}: {
  readonly content: string;
  readonly maxRows?: number;
  readonly disabled?: boolean;
  readonly onToggleCheck?: (rowIndex: number) => void;
  readonly onEditSection?: (section: PageSection) => void;
}) {
  const pageId = useId();
  const pcopy = pavraProactiveCopy(useMessages());
  const allRows = pageRows(content);
  const { total, done } = checklistProgress(allRows);
  const rows = maxRows === undefined ? allRows : allRows.slice(0, maxRows);
  if (rows.length === 0) return null;

  const renderRow = (row: PageRow) => {
    if (row.type === "heading") {
      return (
        <h4
          key={row.index}
          dir="auto"
          className="mt-3 px-1 text-base font-semibold tracking-tight text-foreground wrap-anywhere first:mt-0"
        >
          {row.text}
        </h4>
      );
    }
    if (row.type === "choice") {
      const label = (
        <span dir="auto" className="min-w-0 flex-1 text-sm leading-relaxed wrap-anywhere">
          {row.text}
        </span>
      );
      if (!onToggleCheck) {
        return (
          <div key={row.index} className="flex items-start gap-2.5 px-1.5 py-1">
            <span className="shrink-0 text-muted-foreground">{row.checked ? "◉" : "○"}</span>
            {label}
          </div>
        );
      }
      return (
        <label
          key={row.index}
          className="flex min-h-9 cursor-pointer items-start gap-2.5 rounded-lg px-1.5 py-1.5 hover:bg-accent/60 has-disabled:cursor-not-allowed has-disabled:opacity-64 pointer-coarse:min-h-11"
        >
          <input
            type="radio"
            className="mt-1 size-4 shrink-0 accent-primary"
            name={pageId + "-" + row.group}
            checked={row.checked}
            disabled={disabled}
            onChange={() => onToggleCheck(row.index)}
          />
          {label}
        </label>
      );
    }
    if (row.type === "check") {
      if (onToggleCheck) {
        return (
          <button
            key={row.index}
            type="button"
            role="checkbox"
            aria-checked={row.checked}
            disabled={disabled}
            onClick={() => onToggleCheck(row.index)}
            className="flex min-h-9 w-full cursor-pointer items-start gap-2.5 rounded-lg px-1.5 py-1.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-64"
          >
            <span className="mt-0.5 shrink-0">
              <CheckboxMark checked={row.checked} />
            </span>
            <span
              dir="auto"
              className={cn(
                "min-w-0 flex-1 text-sm leading-relaxed wrap-anywhere",
                row.checked && "text-muted-foreground line-through",
              )}
            >
              {row.text}
            </span>
          </button>
        );
      }
      return (
        <div key={row.index} className="flex items-start gap-2.5 px-1.5 py-1">
          <span className="mt-0.5 shrink-0">
            <CheckboxMark checked={row.checked} />
          </span>
          <span
            dir="auto"
            className={cn(
              "min-w-0 flex-1 text-sm leading-relaxed wrap-anywhere",
              row.checked && "text-muted-foreground line-through",
            )}
          >
            {row.text}
          </span>
        </div>
      );
    }
    if (row.type === "bullet") {
      return (
        <div
          key={row.index}
          className="flex items-start gap-2.5 px-1.5 py-0.5 text-sm leading-relaxed"
        >
          <span
            aria-hidden
            className="mt-2 size-1.5 shrink-0 rounded-full bg-muted-foreground/70"
          />
          <span dir="auto" className="min-w-0 flex-1 wrap-anywhere text-foreground/90">
            {row.text}
          </span>
        </div>
      );
    }
    return (
      <p
        key={row.index}
        dir="auto"
        className="px-1 py-0.5 text-sm leading-relaxed text-foreground/90 wrap-anywhere"
      >
        {row.text}
      </p>
    );
  };

  if (onEditSection && maxRows === undefined) {
    const sections = pageSections(content);
    return (
      <div className="flex flex-col gap-2">
        {total > 1 && (
          <div className="flex items-center gap-3 px-1 py-1.5 text-xs text-muted-foreground tabular-nums">
            <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-foreground/10">
              <div
                className="h-full rounded-full bg-primary"
                style={{ width: (100 * done) / total + "%" }}
              />
            </div>
            <span>
              {done} / {total}
            </span>
          </div>
        )}
        {sections.map((section) => (
          <div
            key={section.id}
            className="group rounded-xl border border-transparent p-1.5 transition-colors hover:border-border/70 hover:bg-muted/20"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1 flex flex-col gap-1">
                {section.rows.map(renderRow)}
              </div>
              <span className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  disabled={disabled}
                  aria-label={
                    section.heading ? `${pcopy.editSection}: ${section.heading}` : pcopy.editSection
                  }
                  onClick={() => onEditSection(section)}
                >
                  <PencilIcon aria-hidden className="size-3" />
                  <span className="hidden sm:inline">{pcopy.editSection}</span>
                </Button>
              </span>
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      {total > 1 && (
        <div className="flex items-center gap-3 px-1 py-1.5 text-xs text-muted-foreground tabular-nums">
          <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-foreground/10">
            <div
              className="h-full rounded-full bg-primary"
              style={{ width: (100 * done) / total + "%" }}
            />
          </div>
          <span>
            {done} / {total}
          </span>
        </div>
      )}
      {rows.map(renderRow)}
    </div>
  );
}

export function AssistantSpacePageBoundary({
  session,
  space,
  viewingPage,
  onOpenPage,
  onClosePage,
  overviewBeforeCard,
  overviewAfterCard,
}: {
  readonly session: AssistantSession;
  readonly space: AssistantSpace;
  readonly viewingPage: boolean;
  readonly onOpenPage: () => void;
  readonly onClosePage: () => void;
  readonly overviewBeforeCard: ReactNode;
  readonly overviewAfterCard: ReactNode;
}) {
  const allowed = useAtomValue(
    projectEnvironment.pavraUpdateSpacePage.permissionAtom(session.threadRef.environmentId),
  );
  if (!allowed) {
    return (
      <>
        {overviewBeforeCard}
        {overviewAfterCard}
      </>
    );
  }
  return (
    <AuthorizedSpacePageBoundary
      session={session}
      space={space}
      viewingPage={viewingPage}
      onOpenPage={onOpenPage}
      onClosePage={onClosePage}
      overviewBeforeCard={overviewBeforeCard}
      overviewAfterCard={overviewAfterCard}
    />
  );
}

interface EditorState {
  readonly baseRevision: string;
  readonly draft: string;
  readonly previewing: boolean;
}

interface RestoreConfirmState {
  readonly version: number;
  readonly baseRevision: string;
}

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

function AuthorizedSpacePageBoundary({
  session,
  space,
  viewingPage,
  onOpenPage,
  onClosePage,
  overviewBeforeCard,
  overviewAfterCard,
}: {
  readonly session: AssistantSession;
  readonly space: AssistantSpace;
  readonly viewingPage: boolean;
  readonly onOpenPage: () => void;
  readonly onClosePage: () => void;
  readonly overviewBeforeCard: ReactNode;
  readonly overviewAfterCard: ReactNode;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const pageAtom = projectEnvironment.pavraSpacePageAtom(session.threadRef, space.id);
  const progress = useAtomValue(pageAtom);
  const retry = useAtomRefresh(pageAtom);
  const updateSpacePage = useAtomCommand(projectEnvironment.pavraUpdateSpacePage, {
    reportFailure: false,
  });

  const [settled, setSettled] = useState<PendingSpacePageReturn | null>(null);
  const subscriptionPage = progress._tag === "Success" ? progress.value : null;
  const activePage = resolveActiveSpacePage(subscriptionPage, settled, space.id);

  // Interactive space RPCs (subscribeApp / updateApp / getContext) reject Space Editor and
  // archived threads on the server; fall back to Main Chat when viewing the docked Space page
  // alongside its Space Editor chat.
  const spaceAppThreadRef = resolveSpaceAppThreadRef(session, activePage?.editorThreadId);
  const interactiveEnabled = session.interactiveSpacesSupported === true;
  const canUpdateSpaceApp = useAtomValue(
    projectEnvironment.pavraUpdateSpaceApp.permissionAtom(spaceAppThreadRef.environmentId),
  );
  const appAtom = interactiveEnabled
    ? projectEnvironment.pavraSpaceAppAtom(spaceAppThreadRef, space.id)
    : IDLE_SPACE_APP_ATOM;
  const appProgress = useAtomValue(appAtom);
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
  const [busy, setBusy] = useState(false);
  const inFlightRef = useRef(false);
  const [actionFailed, setActionFailed] = useState(false);

  const streamApp =
    interactiveEnabled && appProgress._tag === "Success" && appProgress.value.spaceId === space.id
      ? appProgress.value
      : null;
  const activeApp =
    settledApp !== null &&
    settledApp.app.spaceId === space.id &&
    (streamApp === null || streamApp.revision === settledApp.fromRevision)
      ? settledApp.app
      : streamApp;

  const submitAppChange = async (
    change: PavraSpaceAppChange,
    revision?: string,
  ): Promise<PavraSpaceAppSnapshot | null> => {
    if (!interactiveEnabled || !canUpdateSpaceApp) return null;
    const isStateMutation = change.action === "setState" || change.action === "patchState";
    if (!isStateMutation) {
      if (inFlightRef.current || busy) return null;
      inFlightRef.current = true;
      setBusy(true);
      setActionFailed(false);
    }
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
    if (!isStateMutation) {
      inFlightRef.current = false;
      setBusy(false);
    }
    if (outcome._tag === "Success" && outcome.value.spaceId === space.id) {
      setSettledApp({ fromRevision: previousRevision, app: outcome.value });
      return outcome.value;
    }
    if (!isStateMutation) {
      setActionFailed(true);
    }
    return null;
  };

  const fetchLiveContext = async (): Promise<PavraSpaceHostContext> => {
    const outcome = await getSpaceContext({
      environmentId: spaceAppThreadRef.environmentId,
      input: {
        threadId: spaceAppThreadRef.threadId,
        spaceId: space.id,
      },
    });
    if (outcome._tag === "Success") return outcome.value;
    if (activeApp) return activeApp.context;
    throw new Error("Could not load space context.");
  };

  const submitChange = async (
    revision: string,
    change: PavraSpacePageChange,
  ): Promise<PavraSpacePage | null> => {
    if (inFlightRef.current || busy || activePage?.revision !== revision) return null;
    inFlightRef.current = true;
    setBusy(true);
    setActionFailed(false);
    const outcome = await updateSpacePage({
      environmentId: session.threadRef.environmentId,
      input: {
        threadId: session.threadRef.threadId,
        spaceId: space.id,
        revision,
        change,
      },
    });
    inFlightRef.current = false;
    setBusy(false);
    if (outcome._tag === "Success" && outcome.value.spaceId === space.id) {
      setSettled({
        fromRevision: revision,
        page: outcome.value,
      });
      return outcome.value;
    }
    setActionFailed(true);
    return null;
  };

  const openSpaceChat = async (trigger: HTMLButtonElement) => {
    if (!activePage || inFlightRef.current || busy) return;
    const result = await submitChange(activePage.revision, { action: "openEditor" });
    // The drawer, space or thread may have changed while the editor opened.
    if (!trigger.isConnected || !result) return;
    const target = resolveOpenEditorThreadId(result, space.id);
    if (target) session.openChat(target);
    else setActionFailed(true);
  };

  if (viewingPage) {
    return (
      <SpacePageFullView
        session={session}
        space={space}
        progressTag={progress._tag}
        page={activePage}
        spaceApp={activeApp}
        canUpdateSpaceApp={canUpdateSpaceApp}
        busy={busy}
        actionFailed={actionFailed}
        timestampFormat={timestampFormat}
        onRetryLoad={retry}
        onBack={() => {
          setActionFailed(false);
          onClosePage();
        }}
        onClearError={() => setActionFailed(false)}
        onOpenChat={(trigger) => void openSpaceChat(trigger)}
        onSubmitChange={submitChange}
        onSubmitAppChange={submitAppChange}
        onFetchSpaceContext={fetchLiveContext}
      />
    );
  }

  return (
    <>
      {overviewBeforeCard}
      <SpacePageSummaryCard
        progressTag={progress._tag}
        page={activePage}
        spaceApp={activeApp}
        busy={busy}
        actionFailed={actionFailed}
        timestampFormat={timestampFormat}
        onRetryLoad={retry}
        onOpenPage={() => {
          setActionFailed(false);
          onOpenPage();
        }}
        onOpenChat={(trigger) => void openSpaceChat(trigger)}
      />
      {overviewAfterCard}
    </>
  );
}

function SpacePageSummaryCard({
  progressTag,
  page,
  spaceApp,
  busy,
  actionFailed,
  timestampFormat,
  onRetryLoad,
  onOpenPage,
  onOpenChat,
}: {
  readonly progressTag: "Initial" | "Success" | "Failure";
  readonly page: PavraSpacePage | null;
  readonly spaceApp: PavraSpaceAppSnapshot | null;
  readonly busy: boolean;
  readonly actionFailed: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onRetryLoad: () => void;
  readonly onOpenPage: () => void;
  readonly onOpenChat: (trigger: HTMLButtonElement) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const copy = pavraWorkspaceCopy(m);
  const jcopy = pavraJournalCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const current = page?.versions[0] ?? null;
  const currentApp = spaceApp?.mode === "interactive" ? (spaceApp.versions[0] ?? null) : null;
  const hasAppProposal = spaceApp?.proposal != null;

  return (
    <div className="mt-4 rounded-2xl border border-border/80 bg-muted/25 p-3">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {currentApp ? (
            <LayoutGridIcon aria-hidden className="size-4 shrink-0 text-primary" />
          ) : (
            <FileTextIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate text-xs font-semibold text-foreground">{jcopy.page}</span>
          <Badge size="sm" variant={currentApp ? "info" : "secondary"}>
            {currentApp ? pcopy.spaceModeInteractive : jcopy.privatePage}
          </Badge>
        </div>
        {(page?.proposal || hasAppProposal) && (
          <Badge size="sm" variant="info">
            <FileDiffIcon aria-hidden />
            {hasAppProposal ? pcopy.spaceAppProposalTitle : jcopy.proposal}
          </Badge>
        )}
      </div>

      {progressTag === "Failure" ? (
        <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <span className="min-w-0 flex-1 text-destructive-foreground">{copy.loadError}</span>
          <Button size="xs" variant="outline" onClick={onRetryLoad}>
            {copy.reload}
          </Button>
        </div>
      ) : !page ? (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          {gt`Loading…`}
        </p>
      ) : (
        <>
          <button
            type="button"
            className="mt-2 block w-full cursor-pointer rounded-xl px-1 py-1 text-start outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={onOpenPage}
          >
            {currentApp ? (
              <>
                <div className="mb-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <span>
                    {jcopy.version} {currentApp.version}
                  </span>
                  <span aria-hidden>·</span>
                  <TimelineRowTimestamp
                    alwaysVisible
                    createdAt={currentApp.updatedAt}
                    timestampFormat={timestampFormat}
                  />
                </div>
                <p className="text-xs leading-relaxed text-foreground/90">
                  {currentApp.summary ?? pcopy.spaceInteractiveTitle}
                </p>
              </>
            ) : current ? (
              <>
                <div className="mb-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <span>
                    {jcopy.version} {current.version}
                  </span>
                  <span aria-hidden>·</span>
                  <TimelineRowTimestamp
                    alwaysVisible
                    createdAt={current.updatedAt}
                    timestampFormat={timestampFormat}
                  />
                </div>
                <div className="line-clamp-4 overflow-hidden">
                  <SpacePagePreview content={current.content} maxRows={3} />
                </div>
              </>
            ) : (
              <p className="text-xs leading-relaxed text-muted-foreground">{jcopy.pageHint}</p>
            )}
          </button>

          {actionFailed && (
            <p role="alert" className="mt-2 text-xs text-destructive-foreground">
              {copy.saveError}
            </p>
          )}

          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <Button size="xs" variant="outline" onClick={onOpenPage}>
              {currentApp || current || page.proposal || hasAppProposal
                ? jcopy.preview
                : jcopy.edit}
            </Button>
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={busy}
              onClick={(event) => onOpenChat(event.currentTarget)}
            >
              <MessageCircleIcon aria-hidden />
              {page.editorArchived ? jcopy.archivedEditor : jcopy.editor}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function SpacePageFullView({
  session,
  space,
  progressTag,
  page,
  spaceApp,
  canUpdateSpaceApp,
  busy,
  actionFailed,
  timestampFormat,
  onRetryLoad,
  onBack,
  onClearError,
  onOpenChat,
  onSubmitChange,
  onSubmitAppChange,
  onFetchSpaceContext,
}: {
  readonly session: AssistantSession;
  readonly space: AssistantSpace;
  readonly progressTag: "Initial" | "Success" | "Failure";
  readonly page: PavraSpacePage | null;
  readonly spaceApp: PavraSpaceAppSnapshot | null;
  readonly canUpdateSpaceApp: boolean;
  readonly busy: boolean;
  readonly actionFailed: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onRetryLoad: () => void;
  readonly onBack: () => void;
  readonly onClearError: () => void;
  readonly onOpenChat: (trigger: HTMLButtonElement) => void;
  readonly onSubmitChange: (
    revision: string,
    change: PavraSpacePageChange,
  ) => Promise<PavraSpacePage | null>;
  readonly onSubmitAppChange: (
    change: PavraSpaceAppChange,
    revision?: string,
  ) => Promise<PavraSpaceAppSnapshot | null>;
  readonly onFetchSpaceContext: () => Promise<PavraSpaceHostContext>;
}) {
  const m = useMessages();
  const gt = useGT();
  const copy = pavraWorkspaceCopy(m);
  const jcopy = pavraJournalCopy(m);
  const pcopy = pavraProactiveCopy(m);

  const [editorState, setEditorState] = useState<EditorState | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [restoreConfirm, setRestoreConfirm] = useState<RestoreConfirmState | null>(null);
  const [appHistoryOpen, setAppHistoryOpen] = useState(false);
  const [selectedAppVersion, setSelectedAppVersion] = useState<number | null>(null);
  const [restoreAppConfirm, setRestoreAppConfirm] = useState<RestoreConfirmState | null>(null);
  const [switchToMarkdownConfirm, setSwitchToMarkdownConfirm] = useState(false);
  const [previewWidth, setPreviewWidth] = useState<"desktop" | "mobile">("desktop");
  const [exportingHtml, setExportingHtml] = useState(false);
  const hasMemoryPermission = useAtomValue(
    projectEnvironment.pavraMemoryCommand.permissionAtom(session.threadRef.environmentId),
  );
  const canExportHtml =
    session.museSupported === true && session.memorySupported === true && hasMemoryPermission;
  const runMemoryCommand = useAtomCommand(projectEnvironment.pavraMemoryCommand, {
    reportFailure: false,
  });
  const [pendingSectionDraft, setPendingSectionDraft] = useState<{
    readonly targetThreadId: ThreadId;
    readonly existingPrompt: string;
    readonly nextPrompt: string;
  } | null>(null);

  const handleDownloadHtml = async () => {
    if (exportingHtml || !canExportHtml) return;
    setExportingHtml(true);
    const outcome = await runMemoryCommand({
      environmentId: session.threadRef.environmentId,
      input: {
        action: "exportSpaceHtml",
        threadId: session.threadRef.threadId,
        spaceId: space.id,
      },
    });
    setExportingHtml(false);
    if (outcome._tag === "Success" && outcome.value.kind === "spaceHtml") {
      const blob = new Blob([outcome.value.html], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = outcome.value.filename;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } else {
      toastManager.add({ type: "error", title: copy.loadError });
    }
  };

  const applySectionDraft = (
    targetThreadId: ThreadId,
    prompt: string,
    mode: "replace" | "append",
    existingPrompt = "",
  ) => {
    const targetRef = scopeThreadRef(session.threadRef.environmentId, targetThreadId);
    const finalPrompt =
      mode === "append" && existingPrompt.trim()
        ? `${existingPrompt.trimEnd()}\n\n${prompt}`
        : prompt;
    useComposerDraftStore.getState().setPrompt(targetRef, finalPrompt);
    setPendingSectionDraft(null);
    session.openChat(targetThreadId);
  };

  const openEditorWithPrefillPrompt = async (prompt: string) => {
    if (!page || busy) return;
    let targetThreadId = page.editorThreadId && !page.editorArchived ? page.editorThreadId : null;
    if (!targetThreadId) {
      const opened = await onSubmitChange(page.revision, { action: "openEditor" });
      if (!opened) return;
      targetThreadId = resolveOpenEditorThreadId(opened, space.id);
    }
    if (!targetThreadId) {
      toastManager.add({ type: "error", title: copy.saveError });
      return;
    }
    const targetRef = scopeThreadRef(session.threadRef.environmentId, targetThreadId);
    const existingPrompt =
      useComposerDraftStore.getState().draftsByThreadKey[scopedThreadKey(targetRef)]?.prompt ?? "";
    if (existingPrompt.trim().length > 0) {
      setPendingSectionDraft({
        targetThreadId,
        existingPrompt,
        nextPrompt: prompt,
      });
      return;
    }
    applySectionDraft(targetThreadId, prompt, "replace");
  };

  const handleEditSection = async (section: PageSection) => {
    if (!page || busy) return;
    const prompt = buildSpaceSectionEditPrompt({
      spaceTitle: space.title,
      section,
      promptTemplate: {
        withHeading: (spaceTitle, heading, snippet) =>
          `${pcopy.editSectionPromptPrefix} (${spaceTitle} / ${heading}):\n${snippet ? `> ${snippet}\n\n` : "\n"}${pcopy.editSectionPromptAsk} `,
        withoutHeading: (spaceTitle, snippet) =>
          `${pcopy.editSectionPromptPrefix} (${spaceTitle}):\n${snippet ? `> ${snippet}\n\n` : "\n"}${pcopy.editSectionPromptAsk} `,
      },
    });
    await openEditorWithPrefillPrompt(prompt);
  };

  const handleInteractiveRequestEdit = async (hint: string, details?: string) => {
    const prompt = details
      ? `${pcopy.spaceRequestEditPrefix} (${space.title}): ${hint}\n\n${details}`
      : `${pcopy.spaceRequestEditPrefix} (${space.title}): ${hint}`;
    await openEditorWithPrefillPrompt(prompt);
  };

  const currentVersion = page?.versions[0] ?? null;
  const currentAppVersion =
    spaceApp?.mode === "interactive" ? (spaceApp.versions[0] ?? null) : null;
  const previewedVersion =
    page && selectedVersion !== null
      ? (page.versions.find((entry) => entry.version === selectedVersion) ?? null)
      : null;
  const previewedAppVersion =
    spaceApp && selectedAppVersion !== null
      ? (spaceApp.versions.find((entry) => entry.version === selectedAppVersion) ?? null)
      : null;

  const startEditing = (initialContent: string) => {
    if (!page) return;
    onClearError();
    setRestoreConfirm(null);
    setSelectedVersion(null);
    setHistoryOpen(false);
    setEditorState({
      baseRevision: page.revision,
      draft: initialContent,
      previewing: false,
    });
  };

  const publishDraft = async () => {
    if (!page || !editorState || busy) return;
    if (hasSpacePageConflict(editorState.baseRevision, page.revision)) return;
    if (!canSaveSpacePageDraft(editorState.draft)) return;
    const result = await onSubmitChange(editorState.baseRevision, {
      action: "publish",
      content: editorState.draft.trim(),
    });
    if (result) {
      setEditorState(null);
    }
  };

  const toggleCurrentCheck = async (rowIndex: number) => {
    if (!page || !currentVersion || busy) return;
    const next = toggleDraftChecklist(currentVersion.content, rowIndex);
    if (next === currentVersion.content) return;
    await onSubmitChange(page.revision, { action: "toggle", row: rowIndex });
  };

  const confirmProposal = async () => {
    if (!page?.proposal || busy) return;
    await onSubmitChange(page.revision, {
      action: "publish",
      content: page.proposal.content,
    });
  };

  const dismissProposal = async () => {
    if (!page?.proposal || busy) return;
    await onSubmitChange(page.revision, { action: "dismissProposal" });
  };

  const executeRestore = async () => {
    if (!page || !restoreConfirm || busy) return;
    if (hasSpacePageConflict(restoreConfirm.baseRevision, page.revision)) return;
    const result = await onSubmitChange(restoreConfirm.baseRevision, {
      action: "restore",
      version: restoreConfirm.version,
    });
    if (result) {
      setRestoreConfirm(null);
      setSelectedVersion(null);
      setHistoryOpen(false);
    }
  };

  const editorConflict =
    page !== null &&
    editorState !== null &&
    hasSpacePageConflict(editorState.baseRevision, page.revision);
  const restoreConflict =
    page !== null &&
    restoreConfirm !== null &&
    hasSpacePageConflict(restoreConfirm.baseRevision, page.revision);

  const trimmedDraftLength = editorState ? editorState.draft.trim().length : 0;

  return (
    <div className="flex flex-col gap-4 pb-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button size="sm" variant="ghost" disabled={busy} onClick={onBack}>
          <ArrowLeftIcon aria-hidden />
          <span className="max-w-44 truncate">{space.title}</span>
        </Button>
        {page && (
          <div className="flex flex-wrap items-center gap-1.5">
            {!editorState && (currentVersion || currentAppVersion) && (
              <div className="inline-flex rounded-lg border border-border/70 bg-muted/40 p-0.5">
                <Button
                  size="icon-xs"
                  variant={previewWidth === "desktop" ? "secondary" : "ghost-muted"}
                  aria-pressed={previewWidth === "desktop"}
                  aria-label={pcopy.spaceDesktopPreview}
                  onClick={() => setPreviewWidth("desktop")}
                >
                  <MonitorIcon aria-hidden />
                </Button>
                <Button
                  size="icon-xs"
                  variant={previewWidth === "mobile" ? "secondary" : "ghost-muted"}
                  aria-pressed={previewWidth === "mobile"}
                  aria-label={pcopy.spaceMobilePreview}
                  onClick={() => setPreviewWidth("mobile")}
                >
                  <SmartphoneIcon aria-hidden />
                </Button>
              </div>
            )}
            {canExportHtml && (currentVersion || currentAppVersion) && !editorState && (
              <Button
                size="xs"
                variant="outline"
                disabled={busy || exportingHtml}
                onClick={() => void handleDownloadHtml()}
              >
                <DownloadIcon aria-hidden />
                {pcopy.spaceDownloadHtml}
              </Button>
            )}
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={(event) => onOpenChat(event.currentTarget)}
            >
              <MessageCircleIcon aria-hidden />
              {page.editorArchived
                ? jcopy.archivedEditor
                : currentAppVersion
                  ? pcopy.spaceEditInChat
                  : pcopy.spaceChangeSomething}
            </Button>
            {!editorState && !currentAppVersion && (
              <Button
                size="xs"
                variant="secondary"
                disabled={busy}
                onClick={() => startEditing(currentVersion?.content ?? "")}
              >
                <PencilIcon aria-hidden />
                {jcopy.edit}
              </Button>
            )}
          </div>
        )}
      </div>

      {progressTag === "Failure" ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 rounded-2xl border border-border/80 bg-muted/25 px-4 py-3 text-sm"
        >
          <span className="min-w-0 flex-1">{copy.loadError}</span>
          <Button size="sm" variant="outline" onClick={onRetryLoad}>
            {copy.reload}
          </Button>
        </div>
      ) : !page ? (
        <p role="status" className="py-6 text-sm text-muted-foreground">
          {gt`Loading…`}
        </p>
      ) : (
        <>
          {actionFailed && !editorConflict && !restoreConflict && (
            <p role="alert" className="text-sm text-destructive-foreground">
              {copy.saveError}
            </p>
          )}

          {spaceApp?.proposal && !editorState && (
            <section
              aria-label={pcopy.spaceAppProposalTitle}
              className="rounded-2xl border border-info/35 bg-info/6 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                  <LayoutGridIcon aria-hidden className="size-4 text-info-foreground" />
                  {pcopy.spaceAppProposalTitle}
                  <Badge size="sm" variant="info">
                    {pcopy.spaceAppPreviewLabel}
                  </Badge>
                </span>
                <span className="text-xs text-muted-foreground">
                  <TimelineRowTimestamp
                    alwaysVisible
                    createdAt={spaceApp.proposal.updatedAt}
                    timestampFormat={timestampFormat}
                  />
                </span>
              </div>
              {spaceApp.proposal.summary && (
                <p className="mt-1.5 text-xs text-muted-foreground">{spaceApp.proposal.summary}</p>
              )}
              <div className="mt-3">
                <InteractiveSpaceFrame
                  title={`${space.title} (${pcopy.spaceAppPreviewLabel})`}
                  html={spaceApp.proposal.html}
                  state={spaceApp.state}
                  context={spaceApp.context}
                  readOnly
                />
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                {canUpdateSpaceApp && (
                  <>
                    <Button
                      size="xs"
                      disabled={busy}
                      onClick={() => {
                        if (!spaceApp.proposal) return;
                        void onSubmitAppChange(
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
                    >
                      {pcopy.spacePublishApp}
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      disabled={busy}
                      onClick={() =>
                        void onSubmitAppChange({ action: "dismissAppProposal" }, spaceApp.revision)
                      }
                    >
                      {jcopy.dismiss}
                    </Button>
                  </>
                )}
                {spaceApp.editorThreadId && (
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    onClick={() => {
                      if (spaceApp.editorThreadId && spaceApp.proposal) {
                        session.openSource(
                          {
                            kind: "message",
                            threadId: spaceApp.editorThreadId,
                            messageId: spaceApp.proposal.messageId,
                          },
                          spaceApp.proposal.summary ?? space.title,
                        );
                      }
                    }}
                  >
                    <InfoIcon aria-hidden />
                    {copy.source}
                  </Button>
                )}
              </div>
            </section>
          )}

          {page.proposal && !editorState && (
            <section
              aria-label={jcopy.proposal}
              className="rounded-2xl border border-info/35 bg-info/6 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                  <FileDiffIcon aria-hidden className="size-4 text-info-foreground" />
                  {jcopy.proposal}
                  <Badge size="sm" variant="info">
                    {pcopy.spaceProposalBadge}
                  </Badge>
                </span>
                <span className="text-xs text-muted-foreground">
                  <TimelineRowTimestamp
                    alwaysVisible
                    createdAt={page.proposal.updatedAt}
                    timestampFormat={timestampFormat}
                  />
                </span>
              </div>
              <div className="mt-3 rounded-xl border border-border/70 bg-background/80 p-3">
                <SpacePagePreview content={page.proposal.content} />
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                <Button size="xs" disabled={busy} onClick={() => void confirmProposal()}>
                  {jcopy.savePage}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => startEditing(page.proposal?.content ?? "")}
                >
                  {jcopy.edit}
                </Button>
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={busy}
                  onClick={() => void dismissProposal()}
                >
                  {jcopy.dismiss}
                </Button>
                {page.editorThreadId && (
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    onClick={() => {
                      if (page.editorThreadId && page.proposal) {
                        session.openSource(
                          {
                            kind: "message",
                            threadId: page.editorThreadId,
                            messageId: page.proposal.messageId,
                          },
                          page.proposal.content,
                        );
                      }
                    }}
                  >
                    <InfoIcon aria-hidden />
                    {copy.source}
                  </Button>
                )}
              </div>
            </section>
          )}

          {editorState ? (
            <section aria-label={jcopy.edit} className="flex flex-col gap-3">
              <div className="flex rounded-full bg-muted p-1">
                {[false, true].map((isPreview) => (
                  <button
                    key={String(isPreview)}
                    type="button"
                    aria-pressed={editorState.previewing === isPreview}
                    onClick={() => setEditorState({ ...editorState, previewing: isPreview })}
                    className={cn(
                      "min-h-9 flex-1 cursor-pointer rounded-full text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      editorState.previewing === isPreview
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground",
                    )}
                  >
                    {isPreview ? jcopy.preview : jcopy.edit}
                  </button>
                ))}
              </div>

              {editorState.previewing ? (
                <div className="min-h-40 rounded-2xl border border-border/80 bg-muted/20 p-4">
                  {trimmedDraftLength > 0 ? (
                    <SpacePagePreview
                      content={editorState.draft}
                      disabled={busy}
                      onToggleCheck={(rowIndex) =>
                        setEditorState({
                          ...editorState,
                          draft: toggleDraftChecklist(editorState.draft, rowIndex),
                        })
                      }
                    />
                  ) : (
                    <p className="text-sm text-muted-foreground">{jcopy.pageFormat}</p>
                  )}
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  <Textarea
                    autoFocus
                    rows={10}
                    maxLength={PAVRA_PAGE_CHARS}
                    aria-label={jcopy.page}
                    placeholder={jcopy.pageFormat}
                    disabled={busy}
                    value={editorState.draft}
                    onChange={(event) => {
                      onClearError();
                      setEditorState({ ...editorState, draft: event.target.value });
                    }}
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>{jcopy.pageFormat}</span>
                    <span
                      className={cn(
                        "tabular-nums",
                        trimmedDraftLength > PAVRA_PAGE_CHARS && "text-destructive-foreground",
                      )}
                    >
                      {trimmedDraftLength}/{PAVRA_PAGE_CHARS}
                    </span>
                  </div>
                </div>
              )}

              {editorConflict && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/35 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
                >
                  <span className="min-w-0 flex-1">{jcopy.conflict}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      onClearError();
                      setEditorState({
                        baseRevision: page.revision,
                        draft: currentVersion?.content ?? "",
                        previewing: false,
                      });
                    }}
                  >
                    {copy.reload}
                  </Button>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    onClearError();
                    setEditorState(null);
                  }}
                >
                  {copy.cancel}
                </Button>
                <Button
                  size="sm"
                  disabled={busy || editorConflict || !canSaveSpacePageDraft(editorState.draft)}
                  onClick={() => void publishDraft()}
                >
                  {jcopy.savePage}
                </Button>
              </div>
            </section>
          ) : (
            <>
              {currentAppVersion && spaceApp ? (
                <>
                  <section
                    aria-label={pcopy.spaceInteractiveTitle}
                    className={cn(
                      "rounded-2xl border border-border/80 bg-background p-4",
                      previewWidth === "mobile" && "mx-auto w-full max-w-[390px]",
                    )}
                  >
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <Badge size="sm" variant="info">
                          <LayoutGridIcon aria-hidden className="size-3" />
                          {pcopy.spaceModeInteractive}
                        </Badge>
                        <span>
                          {jcopy.version} {currentAppVersion.version}
                        </span>
                        <span aria-hidden>·</span>
                        <TimelineRowTimestamp
                          alwaysVisible
                          createdAt={currentAppVersion.updatedAt}
                          timestampFormat={timestampFormat}
                        />
                        {currentAppVersion.restoredFrom !== null && (
                          <span>
                            {gt`Restored from version ${{ version: currentAppVersion.restoredFrom }}`}
                          </span>
                        )}
                      </div>
                      {canUpdateSpaceApp && (
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          disabled={busy}
                          onClick={() => setSwitchToMarkdownConfirm(true)}
                        >
                          {pcopy.spaceSwitchToMarkdown}
                        </Button>
                      )}
                    </div>
                    <InteractiveSpaceFrame
                      title={space.title}
                      html={currentAppVersion.html}
                      state={spaceApp.state}
                      context={spaceApp.context}
                      readOnly={!canUpdateSpaceApp}
                      onGetContext={onFetchSpaceContext}
                      onSetState={async (nextState) => {
                        const res = await onSubmitAppChange({
                          action: "setState",
                          state: nextState,
                        });
                        if (!res) throw new Error("Could not save state.");
                        return res.state;
                      }}
                      onPatchState={async (patch) => {
                        const res = await onSubmitAppChange({ action: "patchState", patch });
                        if (!res) throw new Error("Could not update state.");
                        return res.state;
                      }}
                      onRequestEdit={(hint, details) =>
                        void handleInteractiveRequestEdit(hint, details)
                      }
                    />
                    {switchToMarkdownConfirm && (
                      <Dialog
                        open
                        onOpenChange={(open) => {
                          if (!open) setSwitchToMarkdownConfirm(false);
                        }}
                      >
                        <DialogPopup className="sm:max-w-md">
                          <DialogHeader>
                            <DialogTitle>{pcopy.spaceSwitchToMarkdown}</DialogTitle>
                            <DialogDescription>{pcopy.spaceSwitchToMarkdownHint}</DialogDescription>
                          </DialogHeader>
                          <DialogFooter>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busy}
                              onClick={() => setSwitchToMarkdownConfirm(false)}
                            >
                              {copy.cancel}
                            </Button>
                            <Button
                              size="sm"
                              variant="destructive-outline"
                              disabled={busy}
                              onClick={async () => {
                                const res = await onSubmitAppChange(
                                  { action: "clearApp" },
                                  spaceApp.revision,
                                );
                                if (res) setSwitchToMarkdownConfirm(false);
                              }}
                            >
                              {pcopy.spaceSwitchToMarkdown}
                            </Button>
                          </DialogFooter>
                        </DialogPopup>
                      </Dialog>
                    )}
                  </section>

                  {spaceApp.versions.length > 0 && (
                    <section
                      aria-label={pcopy.spaceAppVersionsTitle}
                      className="rounded-2xl border border-border/70 bg-muted/20"
                    >
                      <button
                        type="button"
                        aria-expanded={appHistoryOpen}
                        className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-2xl px-3.5 py-2 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        onClick={() => {
                          setAppHistoryOpen(!appHistoryOpen);
                          setRestoreAppConfirm(null);
                        }}
                      >
                        <HistoryIcon
                          aria-hidden
                          className="size-4 shrink-0 text-muted-foreground"
                        />
                        <span className="min-w-0 flex-1 text-sm font-medium">
                          {pcopy.spaceAppVersionsTitle}
                        </span>
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {spaceApp.versions.length}
                        </span>
                        <ChevronDownIcon
                          aria-hidden
                          className={cn(
                            "size-4 shrink-0 text-muted-foreground transition-transform",
                            !appHistoryOpen && "-rotate-90",
                          )}
                        />
                      </button>

                      {appHistoryOpen && (
                        <div className="border-t border-border/60 p-3">
                          <ul className="m-0 flex list-none flex-col gap-1 p-0">
                            {spaceApp.versions.map((entry, index) => {
                              const selected = selectedAppVersion === entry.version;
                              return (
                                <li key={entry.version}>
                                  <button
                                    type="button"
                                    aria-pressed={selected}
                                    className={cn(
                                      "flex min-h-10 w-full cursor-pointer flex-wrap items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-start text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                                      selected && "bg-background font-medium shadow-xs",
                                    )}
                                    onClick={() => {
                                      setRestoreAppConfirm(null);
                                      onClearError();
                                      setSelectedAppVersion(selected ? null : entry.version);
                                    }}
                                  >
                                    <span className="flex flex-wrap items-center gap-1.5">
                                      <span className="font-medium text-foreground">
                                        {jcopy.version} {entry.version}
                                      </span>
                                      {index === 0 && (
                                        <Badge size="sm" variant="secondary">
                                          {jcopy.current}
                                        </Badge>
                                      )}
                                      {entry.summary && (
                                        <span className="truncate text-muted-foreground">
                                          {entry.summary}
                                        </span>
                                      )}
                                    </span>
                                    <span className="shrink-0 text-muted-foreground">
                                      <TimelineRowTimestamp
                                        alwaysVisible
                                        createdAt={entry.updatedAt}
                                        timestampFormat={timestampFormat}
                                      />
                                    </span>
                                  </button>
                                </li>
                              );
                            })}
                          </ul>

                          {previewedAppVersion && (
                            <div className="mt-3 rounded-xl border border-border/80 bg-background p-3">
                              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                                <span className="font-medium text-foreground">
                                  {pcopy.spaceAppPreviewLabel} · {jcopy.version}{" "}
                                  {previewedAppVersion.version}
                                </span>
                                <TimelineRowTimestamp
                                  alwaysVisible
                                  createdAt={previewedAppVersion.updatedAt}
                                  timestampFormat={timestampFormat}
                                />
                              </div>
                              <InteractiveSpaceFrame
                                title={`${space.title} v${previewedAppVersion.version}`}
                                html={previewedAppVersion.html}
                                state={spaceApp.state}
                                context={spaceApp.context}
                                readOnly
                              />
                              {canUpdateSpaceApp &&
                                previewedAppVersion.version !== currentAppVersion.version && (
                                  <div className="mt-3 border-t border-border/60 pt-3">
                                    {restoreAppConfirm?.version === previewedAppVersion.version ? (
                                      <div className="flex flex-col gap-2.5 rounded-xl border border-warning/35 bg-warning/8 p-3">
                                        <p className="text-xs leading-relaxed text-foreground">
                                          {pcopy.spaceAppRestoreHint}
                                        </p>
                                        <div className="flex flex-wrap items-center justify-end gap-1.5">
                                          <Button
                                            size="xs"
                                            variant="outline"
                                            disabled={busy}
                                            onClick={() => setRestoreAppConfirm(null)}
                                          >
                                            {copy.cancel}
                                          </Button>
                                          <Button
                                            size="xs"
                                            disabled={busy}
                                            onClick={async () => {
                                              const res = await onSubmitAppChange(
                                                {
                                                  action: "restoreApp",
                                                  version: previewedAppVersion.version,
                                                },
                                                restoreAppConfirm.baseRevision,
                                              );
                                              if (res) {
                                                setRestoreAppConfirm(null);
                                                setSelectedAppVersion(null);
                                                setAppHistoryOpen(false);
                                              }
                                            }}
                                          >
                                            <RotateCcwIcon aria-hidden />
                                            {jcopy.restore}
                                          </Button>
                                        </div>
                                      </div>
                                    ) : (
                                      <Button
                                        size="xs"
                                        variant="outline"
                                        disabled={busy}
                                        onClick={() =>
                                          setRestoreAppConfirm({
                                            version: previewedAppVersion.version,
                                            baseRevision: spaceApp.revision,
                                          })
                                        }
                                      >
                                        <RotateCcwIcon aria-hidden />
                                        {jcopy.restore}
                                      </Button>
                                    )}
                                  </div>
                                )}
                            </div>
                          )}
                        </div>
                      )}
                    </section>
                  )}
                </>
              ) : currentVersion ? (
                <section
                  aria-label={jcopy.current}
                  className={cn(
                    "rounded-2xl border border-border/80 bg-background p-4",
                    previewWidth === "mobile" && "mx-auto w-full max-w-[390px]",
                  )}
                >
                  <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    <Badge size="sm" variant="secondary">
                      {jcopy.current}
                    </Badge>
                    <span>
                      {jcopy.version} {currentVersion.version}
                    </span>
                    <span aria-hidden>·</span>
                    <TimelineRowTimestamp
                      alwaysVisible
                      createdAt={currentVersion.updatedAt}
                      timestampFormat={timestampFormat}
                    />
                    {currentVersion.restoredFrom !== null && (
                      <span>
                        {gt`Restored from version ${{ version: currentVersion.restoredFrom }}`}
                      </span>
                    )}
                  </div>
                  <SpacePagePreview
                    content={currentVersion.content}
                    disabled={busy}
                    onToggleCheck={(rowIndex) => void toggleCurrentCheck(rowIndex)}
                    onEditSection={(section) => void handleEditSection(section)}
                  />
                </section>
              ) : (
                <div className="rounded-2xl border border-border/70 bg-muted/20 p-4">
                  <p className="text-sm leading-relaxed text-muted-foreground">{jcopy.pageHint}</p>
                  <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                    {jcopy.pageFormat}
                  </p>
                  <div className="mt-3">
                    <Button size="sm" variant="outline" onClick={() => startEditing("")}>
                      <PencilIcon aria-hidden />
                      {jcopy.edit}
                    </Button>
                  </div>
                </div>
              )}

              {page.versions.length > 0 && (
                <section
                  aria-label={jcopy.history}
                  className="rounded-2xl border border-border/70 bg-muted/20"
                >
                  <button
                    type="button"
                    aria-expanded={historyOpen}
                    className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-2xl px-3.5 py-2 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    onClick={() => {
                      setHistoryOpen(!historyOpen);
                      setRestoreConfirm(null);
                    }}
                  >
                    <HistoryIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 text-sm font-medium">{jcopy.history}</span>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {page.versions.length}
                    </span>
                    <ChevronDownIcon
                      aria-hidden
                      className={cn(
                        "size-4 shrink-0 text-muted-foreground transition-transform",
                        !historyOpen && "-rotate-90",
                      )}
                    />
                  </button>

                  {historyOpen && (
                    <div className="border-t border-border/60 p-3">
                      <ul className="m-0 flex list-none flex-col gap-1 p-0">
                        {page.versions.map((entry, index) => {
                          const selected = selectedVersion === entry.version;
                          return (
                            <li key={entry.version}>
                              <button
                                type="button"
                                aria-pressed={selected}
                                className={cn(
                                  "flex min-h-10 w-full cursor-pointer flex-wrap items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-start text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                                  selected && "bg-background font-medium shadow-xs",
                                )}
                                onClick={() => {
                                  setRestoreConfirm(null);
                                  onClearError();
                                  setSelectedVersion(selected ? null : entry.version);
                                }}
                              >
                                <span className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-medium text-foreground">
                                    {jcopy.version} {entry.version}
                                  </span>
                                  {index === 0 && (
                                    <Badge size="sm" variant="secondary">
                                      {jcopy.current}
                                    </Badge>
                                  )}
                                  {entry.restoredFrom !== null && (
                                    <span className="text-muted-foreground">
                                      {gt`Restored from version ${{ version: entry.restoredFrom }}`}
                                    </span>
                                  )}
                                </span>
                                <span className="shrink-0 text-muted-foreground">
                                  <TimelineRowTimestamp
                                    alwaysVisible
                                    createdAt={entry.updatedAt}
                                    timestampFormat={timestampFormat}
                                  />
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>

                      {previewedVersion && (
                        <div className="mt-3 rounded-xl border border-border/80 bg-background p-3">
                          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                            <span className="font-medium text-foreground">
                              {jcopy.preview} · {jcopy.version} {previewedVersion.version}
                            </span>
                            <TimelineRowTimestamp
                              alwaysVisible
                              createdAt={previewedVersion.updatedAt}
                              timestampFormat={timestampFormat}
                            />
                          </div>

                          <SpacePagePreview content={previewedVersion.content} />

                          {currentVersion &&
                            previewedVersion.version !== currentVersion.version && (
                              <div className="mt-3 border-t border-border/60 pt-3">
                                {restoreConfirm?.version === previewedVersion.version ? (
                                  <div className="flex flex-col gap-2.5 rounded-xl border border-warning/35 bg-warning/8 p-3">
                                    <p className="text-xs leading-relaxed text-foreground">
                                      {jcopy.restoreHint}
                                    </p>
                                    {restoreConflict && (
                                      <div
                                        role="alert"
                                        className="flex flex-wrap items-center justify-between gap-2 text-xs text-warning-foreground"
                                      >
                                        <span className="min-w-0 flex-1">{jcopy.conflict}</span>
                                        <Button
                                          size="xs"
                                          variant="outline"
                                          disabled={busy}
                                          onClick={() => {
                                            onClearError();
                                            setRestoreConfirm({
                                              version: previewedVersion.version,
                                              baseRevision: page.revision,
                                            });
                                          }}
                                        >
                                          {copy.reload}
                                        </Button>
                                      </div>
                                    )}
                                    <div className="flex flex-wrap items-center justify-end gap-1.5">
                                      <Button
                                        size="xs"
                                        variant="outline"
                                        disabled={busy}
                                        onClick={() => {
                                          onClearError();
                                          setRestoreConfirm(null);
                                        }}
                                      >
                                        {copy.cancel}
                                      </Button>
                                      <Button
                                        size="xs"
                                        disabled={busy || restoreConflict}
                                        onClick={() => void executeRestore()}
                                      >
                                        <RotateCcwIcon aria-hidden />
                                        {jcopy.restore}
                                      </Button>
                                    </div>
                                  </div>
                                ) : (
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    disabled={busy}
                                    onClick={() => {
                                      onClearError();
                                      setRestoreConfirm({
                                        version: previewedVersion.version,
                                        baseRevision: page.revision,
                                      });
                                    }}
                                  >
                                    <RotateCcwIcon aria-hidden />
                                    {jcopy.restore}
                                  </Button>
                                )}
                              </div>
                            )}
                        </div>
                      )}
                    </div>
                  )}
                </section>
              )}
            </>
          )}
        </>
      )}
      {pendingSectionDraft && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setPendingSectionDraft(null);
          }}
        >
          <DialogPopup className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{pcopy.editSectionDraftTitle}</DialogTitle>
              <DialogDescription>{pcopy.editSectionDraftMessage}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button size="sm" variant="outline" onClick={() => setPendingSectionDraft(null)}>
                {copy.cancel}
              </Button>
              <Button
                size="sm"
                variant="destructive-outline"
                onClick={() =>
                  applySectionDraft(
                    pendingSectionDraft.targetThreadId,
                    pendingSectionDraft.nextPrompt,
                    "replace",
                  )
                }
              >
                {pcopy.replaceDraft}
              </Button>
              <Button
                size="sm"
                onClick={() =>
                  applySectionDraft(
                    pendingSectionDraft.targetThreadId,
                    pendingSectionDraft.nextPrompt,
                    "append",
                    pendingSectionDraft.existingPrompt,
                  )
                }
              >
                {pcopy.appendToDraft}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}
    </div>
  );
}
