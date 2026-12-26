import {
  PAVRA_BRIEF_FOCUS_CHARS,
  normalizeBriefFocus,
  parseBriefFocusTerms,
  type PavraJournal,
  type PavraJournalChange,
} from "@t3tools/contracts/pavraJournal";
import { pavraBriefingCopy } from "@t3tools/shared/pavra/briefingCopy";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useMessages } from "gt-react";
import { useId, useState } from "react";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";

export interface BriefFocusDraft {
  readonly baseRevision: string;
  readonly value: string;
}

export function validateBriefFocus(raw: string): string | null {
  return normalizeBriefFocus(raw);
}

export function hasBriefFocusConflict(baseRevision: string, currentRevision: string): boolean {
  return baseRevision !== currentRevision;
}

export function AssistantBriefFocus({
  journal,
  busy,
  onUpdate,
}: {
  readonly journal: PavraJournal;
  readonly busy: boolean;
  readonly onUpdate: (revision: string, change: PavraJournalChange) => Promise<boolean>;
}) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const jcopy = pavraJournalCopy(m);
  const bcopy = pavraBriefingCopy(m);
  const fieldId = useId();
  const [draft, setDraft] = useState<BriefFocusDraft | null>(null);
  const [failed, setFailed] = useState(false);

  const briefing = journal.briefing;
  if (!briefing) return null;

  const currentFocus = briefing.focus;
  const displayed = draft ? draft.value : currentFocus;
  const normalized = validateBriefFocus(displayed);
  const terms = parseBriefFocusTerms(displayed);
  const trimmedLength = displayed.replace(/\r\n?/gu, "\n").trim().length;
  const invalid = normalized === null;
  const conflict = draft !== null && hasBriefFocusConflict(draft.baseRevision, journal.revision);
  const unchanged = normalized === currentFocus;

  const save = async () => {
    if (busy || !draft || conflict || normalized === null || unchanged) return;
    setFailed(false);
    const ok = await onUpdate(draft.baseRevision, {
      action: "briefFocus",
      focus: normalized,
    });
    if (ok) {
      setDraft(null);
    } else {
      setFailed(true);
    }
  };

  return (
    <div className="border-t border-border/70 pt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <label htmlFor={fieldId} className="text-sm font-semibold text-foreground">
          {bcopy.focus}
        </label>
        <span
          className={cn(
            "text-xs tabular-nums",
            invalid ? "text-destructive-foreground" : "text-muted-foreground",
          )}
        >
          {trimmedLength}/{PAVRA_BRIEF_FOCUS_CHARS}
        </span>
      </div>

      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{bcopy.focusHint}</p>

      <div className="mt-2.5">
        <Textarea
          id={fieldId}
          rows={2}
          maxLength={PAVRA_BRIEF_FOCUS_CHARS}
          aria-invalid={invalid || undefined}
          disabled={busy}
          value={displayed}
          onChange={(event) => {
            setFailed(false);
            const value = event.target.value;
            setDraft((current) => ({
              baseRevision: current?.baseRevision ?? journal.revision,
              value,
            }));
          }}
        />
      </div>

      {terms.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {terms.map((term) => (
            <span
              key={term}
              dir="auto"
              className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground wrap-anywhere"
            >
              {term}
            </span>
          ))}
        </div>
      )}

      {conflict && (
        <div
          role="alert"
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/30 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
        >
          <span className="min-w-0 flex-1">{jcopy.conflict}</span>
          <Button
            size="xs-multiline"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setDraft(null);
              setFailed(false);
            }}
          >
            {copy.reload}
          </Button>
        </div>
      )}

      {failed && !conflict && (
        <p role="alert" className="mt-2 text-xs text-destructive-foreground">
          {copy.saveError}
        </p>
      )}

      {draft !== null && (
        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          <Button
            size="sm-multiline"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setDraft(null);
              setFailed(false);
            }}
          >
            {bcopy.cancel}
          </Button>
          <Button
            size="sm-multiline"
            disabled={busy || conflict || invalid || unchanged}
            onClick={() => void save()}
          >
            {bcopy.save}
          </Button>
        </div>
      )}
    </div>
  );
}
