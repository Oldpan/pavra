import { isPavraVirtualUrl } from "@t3tools/client-runtime/pavra";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import { useEnvironmentPresentation } from "../state/presentation";
import { useEnvironmentQuery } from "../state/query";
import { assetImageCacheKey } from "../lib/assetImageSource";
import { resolveMobileMarkdownMediaSource } from "../lib/markdownMediaSource";
import { acquirePavraCachedFile } from "../lib/pavraMedia";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { MarkdownImageSourceResolver } from "./SelectableMarkdownText.types";
import { normalizeNativeMarkdownUrl } from "../lib/markdownLinks";
import { useCallback, useEffect, useRef } from "react";
import * as Option from "effect/Option";

import { useMessages } from "gt-react-native";

import { assetEnvironment } from "../state/assets";
import { environmentSession, usePreparedConnection } from "../state/session";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";

export function useMarkdownImageSource(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly workspaceRoot: string | null;
  readonly captured?: boolean;
}): MarkdownImageSourceResolver {
  const m = useMessages();
  const { environmentId, threadId, workspaceRoot, captured } = props;
  const connection = usePreparedConnection(environmentId);
  const environment = useEnvironmentPresentation(environmentId);
  const connectionPhase = environment.presentation?.connection.phase;
  const session = useEnvironmentQuery(environmentSession.sessionStateAtom(environmentId));
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: environment.isReady,
      connection: environment.presentation?.connection ?? null,
      session: session.data,
      sessionError: session.error,
    },
    m,
  );
  const httpBaseUrl = Option.isSome(connection) ? connection.value.httpBaseUrl : null;
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, { reportFailure: false });
  const abortControllerRef = useRef<AbortController | null>(null);
  const leasesRef = useRef<Array<() => void>>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases Pavra cached image leases when the markdown host unmounts
  useEffect(() => {
    const controller = new AbortController();
    abortControllerRef.current = controller;
    return () => {
      controller.abort();
      if (abortControllerRef.current === controller) abortControllerRef.current = null;
      for (const dispose of leasesRef.current) dispose();
      leasesRef.current = [];
    };
  }, []);
  return useCallback(
    async (image) => {
      const media = resolveMobileMarkdownMediaSource(image.href, {
        threadId: threadId ?? undefined,
        workspaceRoot,
        imageEmbed: true,
      });
      if (media?.access === "direct") {
        const directUri = normalizeNativeMarkdownUrl(media.uri);
        if (isPavraVirtualUrl(directUri)) {
          throw new Error("Markdown image is unavailable");
        }
        return { uri: directUri };
      }
      if (
        captured ||
        !fileAccess.canReadFiles ||
        media === null ||
        media.access === "unavailable" ||
        httpBaseUrl === null ||
        connectionPhase === "offline" ||
        connectionPhase === "error" ||
        connectionPhase === "unsupported" ||
        connectionPhase === "reconnecting"
      )
        throw new Error("Markdown image is unavailable");
      const result = await createUrl({ environmentId, input: { resource: media.resource } });
      if (result._tag !== "Success") throw new Error("Could not authorize Markdown image");
      const uri = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
      if (uri === null) throw new Error("Markdown image URL is invalid");
      if (!isPavraVirtualUrl(uri)) return { uri };
      const controller = abortControllerRef.current;
      if (controller === null || controller.signal.aborted) {
        throw new Error("Markdown image is unavailable");
      }
      const cached = await acquirePavraCachedFile({
        url: uri,
        signal: controller.signal,
        cacheKey: assetImageCacheKey(environmentId, media.resource, result.value.fileRevision),
      });
      if (cached === null) throw new Error("Markdown image is unavailable");
      if (controller.signal.aborted) {
        cached.dispose();
        throw new Error("Markdown image is unavailable");
      }
      leasesRef.current.push(cached.dispose);
      return { uri: cached.uri };
    },
    [
      captured,
      fileAccess.canReadFiles,
      connectionPhase,
      createUrl,
      environmentId,
      httpBaseUrl,
      threadId,
      workspaceRoot,
    ],
  );
}
