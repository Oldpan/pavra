import { isPavraVirtualUrl } from "@t3tools/client-runtime/pavra";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { WebView } from "react-native-webview";

import { FilePreviewLoading, FilePreviewNotice } from "../features/files/FilePreviewFeedback";
import { preparePdfPreview } from "../lib/pdfPreview";
import { webViewDecelerationRate } from "../lib/webViewDecelerationRate";

export interface PdfPreviewProps {
  readonly uri: string;
  /** Mints a fresh URL for Retry, since a reconnect can move the environment to a new address. */
  readonly refreshUri?: () => Promise<string | null>;
  /** Android: replaces the error when the URL serves something else, such as a web page. */
  readonly onNotPdf?: (error: unknown) => void;
}

export function PdfPreview(props: PdfPreviewProps) {
  const gt = useGT();
  const isPavra = isPavraVirtualUrl(props.uri);
  const [error, setError] = useState<string | null>(null);
  const [prepared, setPrepared] = useState<
    | { readonly sourceUri: string; readonly localUri: string; readonly error: null }
    | { readonly sourceUri: string; readonly localUri: null; readonly error: string }
    | null
  >(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- downloads *.pavra.invalid PDFs into a temporary local file before handing them to WKWebView
  useEffect(() => {
    if (!isPavra) return;
    const controller = new AbortController();
    let dispose: (() => void) | null = null;
    void preparePdfPreview(props.uri, controller.signal).then(
      (file) => {
        if (controller.signal.aborted) {
          file?.dispose();
          return;
        }
        if (file === null) return;
        dispose = file.dispose;
        setPrepared({ sourceUri: props.uri, localUri: file.uri, error: null });
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        setPrepared({
          sourceUri: props.uri,
          localUri: null,
          error: cause instanceof Error ? cause.message : "",
        });
      },
    );
    return () => {
      controller.abort();
      dispose?.();
      dispose = null;
    };
  }, [isPavra, props.uri]);

  const settled = prepared?.sourceUri === props.uri ? prepared : null;
  if (isPavra && settled === null) {
    return <FilePreviewLoading message={gt`Loading PDF...`} background="card" />;
  }
  const effectiveError =
    error ??
    (isPavra && settled?.error !== null
      ? settled?.error || gt`The PDF could not be loaded.`
      : null);
  const sourceUri = isPavra ? (settled?.localUri ?? null) : props.uri;
  const readAccessUrl =
    isPavra && sourceUri !== null ? sourceUri.slice(0, sourceUri.lastIndexOf("/") + 1) : undefined;

  return (
    <View className="flex-1 bg-card">
      {effectiveError ? (
        <FilePreviewNotice title={gt`Could not load PDF`}>{effectiveError}</FilePreviewNotice>
      ) : null}
      {sourceUri !== null ? (
        <WebView
          source={{ uri: sourceUri }}
          allowingReadAccessToURL={readAccessUrl}
          originWhitelist={["*"]}
          automaticallyAdjustContentInsets={false}
          decelerationRate={webViewDecelerationRate}
          contentInsetAdjustmentBehavior="never"
          startInLoadingState
          onError={(event) =>
            setError(event.nativeEvent.description || gt`The PDF could not be loaded.`)
          }
          onHttpError={(event) =>
            setError(gt`The server returned HTTP ${{ statusCode: event.nativeEvent.statusCode }}.`)
          }
          renderLoading={() => (
            <FilePreviewLoading message={gt`Loading PDF...`} background="card" />
          )}
          style={{ flex: 1, backgroundColor: "transparent" }}
        />
      ) : null}
    </View>
  );
}
