import { PAVRA_SUMMARY_CHARS } from "@t3tools/contracts/pavraJournal";
import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import type {
  PavraJournal,
  PavraJournalChange,
  PavraJournalNote,
} from "@t3tools/contracts/pavraJournal";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react";
import {
  BookOpenIcon,
  ChevronDownIcon,
  InfoIcon,
  NotebookTextIcon,
  Share2Icon,
  Trash2Icon,
} from "lucide-react";
import { useId, useState } from "react";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";

export function validateShareSummary(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > PAVRA_SUMMARY_CHARS) return null;
  return trimmed;
}

interface ShareDialogState {
  readonly noteId: string;
  readonly baseRevision: string;
  readonly initialSummary: string;
  readonly draft: string;
}

export function AssistantJournalMemory({
  session,
  journal,
  busy,
  timestampFormat,
  initialNotesOpen = false,
  onUpdate,
}: {
  readonly session: Pick<AssistantSession, "openSource">;
  readonly journal: PavraJournal;
  readonly busy: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly initialNotesOpen?: boolean;
  readonly onUpdate: (revision: string, change: PavraJournalChange) => Promise<boolean>;
}) {
  const m = useMessages();
  const gt = useGT();
  const copy = pavraWorkspaceCopy(m);
  const jcopy = pavraJournalCopy(m);
  const idPrefix = useId();

  const [notesOpen, setNotesOpen] = useState(initialNotesOpen);
  const [sharedOpen, setSharedOpen] = useState(false);
  const [removal, setRemoval] = useState<{
    revision: string;
    summary: string;
    change: Extract<PavraJournalChange, { action: "forget" | "unshare" }>;
  } | null>(null);
  const [removeFailed, setRemoveFailed] = useState(false);
  const [sharing, setSharing] = useState<ShareDialogState | null>(null);
  const [shareFailed, setShareFailed] = useState(false);

  const openShareDialog = (note: PavraJournalNote) => {
    setShareFailed(false);
    setSharing({
      noteId: note.id,
      baseRevision: journal.revision,
      initialSummary: note.summary,
      draft: note.summary.slice(0, PAVRA_SUMMARY_CHARS),
    });
  };

  const remove = async () => {
    if (!removal || busy || removal.revision !== journal.revision) return;
    setRemoveFailed(false);
    if (await onUpdate(removal.revision, removal.change)) setRemoval(null);
    else setRemoveFailed(true);
  };
  const removalLabel = removal?.change.action === "forget" ? jcopy.forget : jcopy.unshare;

  const notesPanelId = `${idPrefix}-notes`;
  const sharedPanelId = `${idPrefix}-shared`;

  return (
    <div className="mb-4 flex flex-col gap-2">
      <div className="rounded-2xl border border-border/70 bg-muted/20">
        <button
          type="button"
          aria-expanded={notesOpen}
          aria-controls={notesPanelId}
          className="flex min-h-12 w-full cursor-pointer items-center gap-3 rounded-2xl px-3.5 py-2.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => setNotesOpen(!notesOpen)}
        >
          <NotebookTextIcon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{jcopy.notes}</span>
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
            {journal.notes.length}
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform",
              !notesOpen && "-rotate-90",
            )}
          />
        </button>

        {notesOpen && (
          <div id={notesPanelId} className="border-t border-border/60 px-3.5 py-3">
            <p className="text-xs leading-relaxed text-muted-foreground">{jcopy.privateHint}</p>
            {journal.notes.length === 0 ? (
              <p className="mt-3 text-sm text-muted-foreground">{jcopy.noNotes}</p>
            ) : (
              <ul className="mt-2 m-0 list-none divide-y divide-border/70 p-0">
                {journal.notes.map((note) => (
                  <li key={note.id} className="py-3 first:pt-2 last:pb-0">
                    <p
                      dir="auto"
                      className="text-sm leading-relaxed whitespace-pre-line wrap-anywhere text-foreground"
                    >
                      {note.summary}
                    </p>
                    <div className="mt-1.5 text-xs text-muted-foreground">
                      <TimelineRowTimestamp
                        alwaysVisible
                        createdAt={note.updatedAt}
                        timestampFormat={timestampFormat}
                      />
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => openShareDialog(note)}
                      >
                        <Share2Icon aria-hidden />
                        {jcopy.share}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost-muted"
                        onClick={() => session.openSource(note.source, note.summary)}
                      >
                        <InfoIcon aria-hidden />
                        {copy.source}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost-destructive"
                        disabled={busy}
                        onClick={() => {
                          setRemoveFailed(false);
                          setRemoval({
                            revision: journal.revision,
                            summary: note.summary,
                            change: { action: "forget", noteId: note.id },
                          });
                        }}
                      >
                        <Trash2Icon aria-hidden />
                        {jcopy.forget}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-border/70 bg-muted/20">
        <button
          type="button"
          aria-expanded={sharedOpen}
          aria-controls={sharedPanelId}
          className="flex min-h-12 w-full cursor-pointer items-center gap-3 rounded-2xl px-3.5 py-2.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => setSharedOpen(!sharedOpen)}
        >
          <BookOpenIcon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{jcopy.shared}</span>
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
            {journal.shared.length}
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform",
              !sharedOpen && "-rotate-90",
            )}
          />
        </button>

        {sharedOpen && (
          <div id={sharedPanelId} className="border-t border-border/60 px-3.5 py-3">
            {journal.shared.length === 0 ? (
              <p className="text-sm text-muted-foreground">{gt`No shared summaries yet.`}</p>
            ) : (
              <ul className="m-0 list-none divide-y divide-border/70 p-0">
                {journal.shared.map((item) => (
                  <li key={item.id} className="py-3 first:pt-0 last:pb-0">
                    <p
                      dir="auto"
                      className="text-sm leading-relaxed whitespace-pre-line wrap-anywhere text-foreground"
                    >
                      {item.summary}
                    </p>
                    <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs text-muted-foreground">
                        <TimelineRowTimestamp
                          alwaysVisible
                          createdAt={item.updatedAt}
                          timestampFormat={timestampFormat}
                        />
                      </span>
                      <Button
                        size="xs"
                        variant="ghost-destructive"
                        disabled={busy}
                        onClick={() => {
                          setRemoveFailed(false);
                          setRemoval({
                            revision: journal.revision,
                            summary: item.summary,
                            change: { action: "unshare", id: item.id },
                          });
                        }}
                      >
                        {jcopy.unshare}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {removal && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!busy && !open) setRemoval(null);
          }}
        >
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>{removalLabel}</DialogTitle>
            </DialogHeader>
            <DialogPanel>
              <p className="text-sm leading-relaxed whitespace-pre-line wrap-anywhere" dir="auto">
                {removal.summary}
              </p>
              {(removal.revision !== journal.revision || removeFailed) && (
                <p role="alert" className="mt-2 text-xs text-destructive-foreground">
                  {removal.revision !== journal.revision ? jcopy.conflict : copy.saveError}
                </p>
              )}
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setRemoval(null)}>
                {copy.cancel}
              </Button>
              <Button
                variant="destructive"
                disabled={busy || removal.revision !== journal.revision}
                onClick={() => void remove()}
              >
                {removalLabel}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}
      {sharing && (
        <ShareNoteDialog
          journal={journal}
          sharing={sharing}
          busy={busy}
          failed={shareFailed}
          onChange={(next) => {
            setShareFailed(false);
            setSharing(next);
          }}
          onClose={() => {
            if (!busy) {
              setShareFailed(false);
              setSharing(null);
            }
          }}
          onConfirm={async (revision, summary) => {
            setShareFailed(false);
            const ok = await onUpdate(revision, {
              action: "share",
              noteId: sharing.noteId,
              summary,
            });
            if (ok) {
              setSharing(null);
            } else {
              setShareFailed(true);
            }
          }}
        />
      )}
    </div>
  );
}

function ShareNoteDialog({
  journal,
  sharing,
  busy,
  failed,
  onChange,
  onClose,
  onConfirm,
}: {
  readonly journal: PavraJournal;
  readonly sharing: ShareDialogState;
  readonly busy: boolean;
  readonly failed: boolean;
  readonly onChange: (next: ShareDialogState) => void;
  readonly onClose: () => void;
  readonly onConfirm: (revision: string, summary: string) => Promise<void>;
}) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const jcopy = pavraJournalCopy(m);

  const latestNote = journal.notes.find((note) => note.id === sharing.noteId);
  const missing = !latestNote;
  const conflict = !missing && journal.revision !== sharing.baseRevision;
  const trimmed = sharing.draft.trim();
  const validSummary = validateShareSummary(sharing.draft);

  const reload = () => {
    if (!latestNote) return;
    const edited = sharing.draft !== sharing.initialSummary.slice(0, PAVRA_SUMMARY_CHARS);
    onChange({
      noteId: latestNote.id,
      baseRevision: journal.revision,
      initialSummary: latestNote.summary,
      draft: edited ? sharing.draft : latestNote.summary.slice(0, PAVRA_SUMMARY_CHARS),
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{jcopy.share}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <p className="text-sm leading-relaxed text-muted-foreground">{jcopy.shareHint}</p>

          <div className="flex flex-col gap-1.5">
            <Textarea
              autoFocus
              rows={4}
              maxLength={PAVRA_SUMMARY_CHARS}
              aria-label={jcopy.share}
              disabled={busy || missing}
              value={sharing.draft}
              onChange={(event) => onChange({ ...sharing, draft: event.target.value })}
            />
            <span
              className={cn(
                "text-end text-xs tabular-nums",
                trimmed.length > PAVRA_SUMMARY_CHARS
                  ? "text-destructive-foreground"
                  : "text-muted-foreground",
              )}
            >
              {trimmed.length}/{PAVRA_SUMMARY_CHARS}
            </span>
          </div>

          <div className="rounded-xl border border-border/70 bg-muted/30 p-3">
            <div className="mb-1 text-xs font-medium text-muted-foreground">{jcopy.preview}</div>
            {trimmed ? (
              <p
                dir="auto"
                className="text-sm leading-relaxed whitespace-pre-line wrap-anywhere text-foreground"
              >
                {trimmed}
              </p>
            ) : (
              <p className="text-xs leading-relaxed text-muted-foreground">{jcopy.shareHint}</p>
            )}
          </div>

          {missing && (
            <p role="alert" className="text-sm text-warning-foreground">
              {copy.unavailable}
            </p>
          )}

          {conflict && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 text-sm text-warning-foreground"
            >
              <span className="min-w-0 flex-1">{jcopy.conflict}</span>
              <Button size="sm" variant="outline" disabled={busy} onClick={reload}>
                {copy.reload}
              </Button>
            </div>
          )}

          {failed && !missing && !conflict && (
            <p role="alert" className="text-sm text-destructive-foreground">
              {copy.saveError}
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {copy.cancel}
          </Button>
          <Button
            disabled={busy || missing || conflict || validSummary === null}
            onClick={() => {
              if (validSummary !== null) void onConfirm(sharing.baseRevision, validSummary);
            }}
          >
            {jcopy.confirmShare}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
