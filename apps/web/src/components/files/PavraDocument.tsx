import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { lazy, Suspense } from "react";
import { readPavraAsset } from "~/assets/pavraMedia";
import { FileSurfaceFailure, FileSurfaceLoading } from "./fileSurfaceChrome";

const DocumentPages = lazy(() => import("./DocumentPages"));

const documentSource = Atom.family((src: string) =>
  Atom.make(
    Effect.promise(async (signal) => {
      const blob = await readPavraAsset(src, signal).catch(() => null);
      if (!blob || blob.size > 4 * 1024 * 1024 || !/^text\/html(?:;|$)/i.test(blob.type))
        return null;
      return blob.text().catch(() => null);
    }),
  ).pipe(Atom.setIdleTTL(0)),
);

// A signed HTML grant is private to the relay. Use the existing script-free
// document sandbox, which also strips links and network subresources.
export function PavraDocument(props: {
  readonly src: string;
  readonly title: string;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  const result = useAtomValue(documentSource(props.src));
  if (result._tag === "Initial") return <FileSurfaceLoading />;
  if (result._tag !== "Success" || result.value === null) {
    return <FileSurfaceFailure message={gt`Unable to load file preview.`} />;
  }
  return (
    <div className={props.className ?? "flex min-h-0 flex-1 flex-col"}>
      <Suspense fallback={<FileSurfaceLoading />}>
        <DocumentPages html={result.value} name={props.title} details={props.title} />
      </Suspense>
    </div>
  );
}
