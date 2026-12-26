import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  openLibraryHit,
  searchLibrary,
  type LibraryHit,
  type LibrarySearchInput,
} from "@t3tools/client-runtime/pavra/journal";
import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import type { PavraJournal } from "@t3tools/contracts/pavraJournal";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskCopy } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useMessages } from "gt-react";
import { ChevronRightIcon, ExternalLinkIcon } from "lucide-react";
import { useDeferredValue, useState, type ReactNode } from "react";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { projectEnvironment } from "~/state/projects";

interface Props extends LibrarySearchInput {
  readonly session: AssistantSession;
  readonly timestampFormat: TimestampFormat;
  readonly clearSearchToken?: number;
}
export function AssistantLibrarySearch({
  children,
  clearSearchToken,
  ...props
}: Props & { readonly children: ReactNode }) {
  const copy = pavraWorkspaceCopy(useMessages());
  const [text, setText] = useState("");
  const [lastClearToken, setLastClearToken] = useState(clearSearchToken ?? 0);
  if (
    clearSearchToken !== undefined &&
    clearSearchToken > 0 &&
    clearSearchToken !== lastClearToken
  ) {
    setLastClearToken(clearSearchToken);
    if (text) setText("");
  }
  const query = useDeferredValue(text.trim());
  return (
    <>
      <div className="mb-4 flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <Input
            type="search"
            autoComplete="off"
            maxLength={120}
            aria-label={copy.searchLibrary}
            placeholder={copy.search}
            value={text}
            onChange={(event) => setText(event.currentTarget.value)}
          />
        </div>
        {text && (
          <Button size="sm" variant="ghost-muted" onClick={() => setText("")}>
            {copy.cancel}
          </Button>
        )}
      </div>
      {text.trim() && query ? (
        <div aria-busy={query !== text.trim()}>
          <p className="mb-2 text-xs/5 text-muted-foreground">{copy.searchHint}</p>
          {props.session.journalSupported ? (
            <WithJournal {...props} query={query} />
          ) : (
            <Results key={query} {...props} query={query} journal={null} />
          )}
        </div>
      ) : (
        children
      )}
    </>
  );
}

function WithJournal(props: Props & { readonly query: string }) {
  const atom = projectEnvironment.pavraJournalAtom(props.session.threadRef);
  const progress = useAtomValue(atom);
  const reload = useAtomRefresh(atom);
  const copy = pavraWorkspaceCopy(useMessages());
  return (
    <>
      {progress._tag === "Failure" && (
        <Button variant="outline" size="sm" onClick={reload}>
          {copy.reload}
        </Button>
      )}
      <Results
        key={props.query}
        {...props}
        journal={progress._tag === "Success" ? progress.value : null}
      />
    </>
  );
}

function Results(props: Props & { readonly query: string; readonly journal: PavraJournal | null }) {
  const { session, query, journal, timestampFormat } = props;
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const { notes, shared } = pavraJournalCopy(m);
  const labels = {
    ...copy,
    notes,
    shared,
    results: pavraTrackingCopy(m).results,
    tasks: pavraTaskCopy(m).tasks,
  };
  const [filter, setFilter] = useState<LibraryHit["kind"] | "all">("all");
  const [limit, setLimit] = useState(12);
  const hits = searchLibrary({ ...props, pcopy: pavraProactiveCopy(m) }, journal, query);
  const kinds = new Set(hits.map((item) => item.kind));
  const active = filter !== "all" && kinds.has(filter) ? filter : "all";
  const list = active === "all" ? hits : hits.filter((hit) => hit.kind === active);
  return (
    <>
      {kinds.size > 1 && (
        <div className="mb-3 flex flex-wrap items-center gap-1">
          {(["all", ...kinds] as const).map((kind) => (
            <Button
              key={kind}
              size="sm-pill"
              variant={active === kind ? "outline" : "ghost-muted"}
              aria-pressed={active === kind}
              onClick={() => {
                setFilter(kind);
                setLimit(12);
              }}
            >
              {labels[kind]}
            </Button>
          ))}
        </div>
      )}
      {!list.length && (
        <p role="status" className="my-8 text-center text-sm text-muted-foreground">
          {copy.emptySearch}
        </p>
      )}
      <div className="divide-y divide-border">
        {list.slice(0, limit).map((hit) => {
          const text = (
            <span className="min-w-0 flex-1">
              <span className="mb-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                {labels[hit.kind]}
                {hit.updatedAt && (
                  <TimelineRowTimestamp
                    alwaysVisible
                    timestampFormat={timestampFormat}
                    createdAt={hit.updatedAt}
                  />
                )}
              </span>
              {hit.title && <span className="block truncate font-medium">{hit.title}</span>}
              <span className="text-sm leading-relaxed wrap-anywhere">
                {hit.before}
                <mark className="rounded-sm bg-warning/20 text-foreground">{hit.match}</mark>
                {hit.after}
              </span>
            </span>
          );
          const row =
            "flex w-full cursor-pointer items-center gap-2 py-3 text-start hover:bg-accent";
          if (hit.target?.kind === "news")
            return (
              <a
                key={hit.key}
                href={hit.target.url}
                className={row}
                target="_blank"
                rel="noreferrer noopener"
              >
                {text}
                <ExternalLinkIcon className="size-4 text-muted-foreground" />
              </a>
            );
          return hit.target ? (
            <button
              key={hit.key}
              type="button"
              className={row}
              onClick={() => openLibraryHit(session, hit)}
            >
              {text}
              <ChevronRightIcon className="size-4 text-muted-foreground" />
            </button>
          ) : (
            <div key={hit.key} className="flex py-3">
              {text}
            </div>
          );
        })}
      </div>
      {list.length > limit && (
        <Button variant="ghost-muted" onClick={() => setLimit(limit + 12)}>
          {copy.more}
        </Button>
      )}
    </>
  );
}
