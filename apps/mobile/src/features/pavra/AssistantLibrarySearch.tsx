import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  openLibraryHit,
  searchLibrary,
  type LibraryHit,
  type LibrarySearchInput,
} from "@t3tools/client-runtime/pavra/journal";
import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import type { PavraJournal } from "@t3tools/contracts/pavraJournal";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskCopy } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useMessages } from "gt-react-native";
import { useDeferredValue, useState, type ReactNode } from "react";
import { Keyboard, Pressable, ScrollView, View } from "react-native";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { projectEnvironment } from "../../state/projects";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";

interface Props extends LibrarySearchInput {
  readonly session: AssistantSession;
  readonly clearToken?: number;
}

export function AssistantLibrarySearch({
  children,
  clearToken = 0,
  ...props
}: Props & { readonly children: ReactNode }) {
  const copy = pavraWorkspaceCopy(useMessages());
  const [text, setText] = useState("");
  const [prevClearToken, setPrevClearToken] = useState(clearToken);
  if (prevClearToken !== clearToken) {
    setPrevClearToken(clearToken);
    if (clearToken > 0 && text.length > 0) setText("");
  }
  const query = useDeferredValue(text.trim());
  return (
    <>
      <View className="mb-4 flex-row items-center gap-2">
        <AppTextInput
          className="min-h-12 min-w-0 flex-1"
          value={text}
          onChangeText={setText}
          maxLength={120}
          accessibilityLabel={copy.searchLibrary}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          placeholder={copy.search}
          returnKeyType="search"
        />
        {text ? (
          <Button
            size="compact"
            tone="text"
            label={copy.cancel}
            onPress={() => {
              setText("");
              Keyboard.dismiss();
            }}
          />
        ) : null}
      </View>
      {text.trim() && query ? (
        <>
          <Text className="mb-2 text-sm text-foreground-secondary">{copy.searchHint}</Text>
          {props.session.journalSupported ? (
            <WithJournal {...props} query={query} />
          ) : (
            <Results key={query} {...props} journal={null} query={query} />
          )}
        </>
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
      {progress._tag === "Failure" ? (
        <Button label={copy.reload} size="compact" onPress={reload} />
      ) : null}
      <Results
        key={props.query}
        {...props}
        journal={progress._tag === "Success" ? progress.value : null}
      />
    </>
  );
}

function Results(props: Props & { readonly query: string; readonly journal: PavraJournal | null }) {
  const { session, query, journal } = props;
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
  const format = useMessageTimeFormatter();
  const [filter, setFilter] = useState<LibraryHit["kind"] | "all">("all");
  const [limit, setLimit] = useState(12);
  const hits = searchLibrary({ ...props, pcopy: pavraProactiveCopy(m) }, journal, query);
  const kinds = new Set(hits.map((item) => item.kind));
  const active = filter !== "all" && kinds.has(filter) ? filter : "all";
  const list = active === "all" ? hits : hits.filter((hit) => hit.kind === active);
  const open = async (hit: LibraryHit) => {
    Keyboard.dismiss();
    if (hit.target?.kind === "news") {
      if (!(await tryOpenExternalUrl(hit.target.url))) Dialog.alert(copy.unavailable);
    } else openLibraryHit(session, hit);
  };
  return (
    <>
      {kinds.size > 1 ? (
        <ScrollView
          horizontal
          keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={false}
        >
          {(["all", ...kinds] as const).map((kind) => (
            <Pressable
              key={kind}
              accessibilityRole="button"
              accessibilityState={{ selected: active === kind }}
              className={cn(
                "mr-2 min-h-11 items-center justify-center rounded-full px-3 active:opacity-60",
                active === kind && "bg-subtle",
              )}
              onPress={() => {
                setFilter(kind);
                setLimit(12);
              }}
            >
              <Text
                className={cn(
                  "text-sm",
                  active === kind ? "font-t3-medium" : "text-foreground-secondary",
                )}
              >
                {labels[kind]}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}
      {!list.length ? (
        <Text
          accessibilityLiveRegion="polite"
          className="my-6 text-center text-sm text-foreground-secondary"
        >
          {copy.emptySearch}
        </Text>
      ) : null}
      {list.slice(0, limit).map((hit) => {
        const content = (
          <View className="min-w-0 flex-1 gap-1">
            <Text className="text-sm text-foreground-secondary">
              {labels[hit.kind]}
              {hit.updatedAt ? " · " + format(hit.updatedAt) : ""}
            </Text>
            {hit.title ? (
              <Text numberOfLines={1} className="font-t3-medium text-base">
                {hit.title}
              </Text>
            ) : null}
            <Text className="text-base leading-relaxed">
              {hit.before}
              <Text className="font-t3-semibold text-primary-text">{hit.match}</Text>
              {hit.after}
            </Text>
          </View>
        );
        return hit.target ? (
          <Pressable
            key={hit.key}
            accessibilityRole={hit.target.kind === "news" ? "link" : "button"}
            className="flex-row items-center gap-2 border-b border-border-subtle py-3 active:opacity-60"
            onPress={() => void open(hit)}
          >
            {content}
            <SymbolView
              name={hit.target.kind === "news" ? "arrow.up.right" : "chevron.right"}
              size={15}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
        ) : (
          <View key={hit.key} className="flex-row border-b border-border-subtle py-3">
            {content}
          </View>
        );
      })}
      {list.length > limit ? (
        <Button tone="text" label={copy.more} onPress={() => setLimit(limit + 12)} />
      ) : null}
    </>
  );
}
