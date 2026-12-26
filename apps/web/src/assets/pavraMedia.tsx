import { useAtomValue } from "@effect/atom-react";
import { isPavraVirtualUrl, resolvePavraRelayUrl } from "@t3tools/client-runtime/pavra";
import { PAVRA_MAX_BODY } from "@t3tools/shared/pavra/relay";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type { ComponentProps } from "react";
import { localFileUrl } from "../components/files/archiveImageUrl";

const downloads = Semaphore.makeUnsafe(4);
// Let existing media error handlers run without sending a signed URL to native networking.
const unavailable = "data:,";

export async function readPavraAsset(src: string, signal: AbortSignal) {
  const target = resolvePavraRelayUrl(src, "http");
  if (!target || !/^\/api\/assets\/[\w.-]+\/[^/?#]+(?:\?.*)?$/u.test(target.path)) return null;
  const response = await fetch(target.url, { signal });
  if (!response.ok) return null;
  return response.blob();
}

async function readAsset(src: string, signal: AbortSignal) {
  const blob = await readPavraAsset(src, signal);
  if (!blob) return null;
  if (signal.aborted || !blob.size || blob.size > PAVRA_MAX_BODY) return null;
  const mime = blob.type.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!/^(?:image|audio|video)\/[\w.+-]+$/u.test(mime) && mime !== "application/octet-stream")
    return null;
  return localFileUrl(blob, new URL(src).pathname);
}

// Keep the signed URL as the resource identity. Only the final DOM consumer gets a
// temporary local URL, shared by the preview, timeline and optimistic handoff.
const mediaSource = Atom.family((src: string) =>
  Atom.make((get) => {
    let disposed = false;
    let release: (() => void) | undefined;
    get.addFinalizer(() => {
      disposed = true;
      release?.();
    });
    return Effect.promise(async (signal) => {
      const file = await readAsset(src, signal).catch(() => null);
      if (!file) return unavailable;
      if (disposed || signal.aborted) {
        file.revoke();
        return unavailable;
      }
      release = file.revoke;
      const fragment = src.indexOf("#");
      return fragment === -1 ? file.url : file.url + src.slice(fragment);
    }).pipe(downloads.withPermits(1));
  }).pipe(Atom.setIdleTTL(0)),
);

const emptySource = Atom.make(AsyncResult.initial<string>());

export function pavraMediaSourceAtom(src: string | null | undefined) {
  return src && isPavraVirtualUrl(src) ? mediaSource(src) : null;
}

export function usePavraMediaSource(src: string | null | undefined) {
  const media = pavraMediaSourceAtom(src);
  const result = useAtomValue(media ?? emptySource);
  return media === null ? (src ?? undefined) : AsyncResult.getOrElse(result, () => undefined);
}

export function MediaImage({ src, ...props }: ComponentProps<"img">) {
  const display = usePavraMediaSource(src);
  return <img {...props} src={display} />;
}
