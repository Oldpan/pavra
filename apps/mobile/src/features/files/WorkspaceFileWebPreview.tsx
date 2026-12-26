import { useAtomValue } from "@effect/atom-react";
import { decodeUndeclaredUtf8Html } from "@t3tools/client-runtime/file-preview";
import { isPavraVirtualUrl } from "@t3tools/client-runtime/pavra";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { File } from "expo-file-system";
import { T, useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { WebView } from "react-native-webview";
import { SafeAreaView } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { FilePreviewLoading } from "./FilePreviewFeedback";
import { LoadingStrip } from "../../components/ui/LoadingStrip";
import { PdfPreview } from "../../components/PdfPreview";
import { ControlPill } from "../../components/ui/ControlPill";
import { useHardwareBack } from "../../lib/backHandler";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { readPavraTextPreview } from "../../lib/pavraMedia";
import { useCutWebViewLoad } from "../../lib/useCutWebViewLoad";
import { isPdfPreviewUri } from "../../lib/pdfPreview";
import { webViewDecelerationRate } from "../../lib/webViewDecelerationRate";
import { useContentTopInset } from "../../components/ui/useBarInset";

interface LoadHandlers {
  readonly onLoad?: (() => void) | undefined;
  readonly onLoadError?: (() => void) | undefined;
}

/** Null when the web view can load the file by its URL. */
const localHtmlAtom = Atom.family((uri: string) =>
  Atom.make(
    Effect.promise(() => new File(uri).bytes().then(decodeUndeclaredUtf8Html, () => null)),
  ).pipe(Atom.withLabel("local-html-preview")),
);

export function WorkspaceFileWebPreview(props: LoadHandlers & { readonly uri: string | null }) {
  const gt = useGT();
  if (props.uri === null) {
    return <FilePreviewLoading message={gt`Preparing preview...`} background="card" />;
  }
  // WKWebView reads a local page that declares no encoding as Windows-1252; Android assumes UTF-8.
  if (Platform.OS === "ios" && props.uri.startsWith("file:")) {
    return <LocalHtmlPreview key={props.uri} {...props} uri={props.uri} />;
  }
  return <DocumentWebPreview key={props.uri} {...props} uri={props.uri} />;
}

function LocalHtmlPreview(props: LoadHandlers & { readonly uri: string }) {
  const gt = useGT();
  const html = useAtomValue(localHtmlAtom(props.uri));
  if (AsyncResult.isInitial(html)) {
    return <FilePreviewLoading message={gt`Preparing preview...`} background="card" />;
  }
  return <DocumentWebPreview {...props} html={AsyncResult.getOrElse(html, () => null)} />;
}

function isOtherSiteWebLink(url: string, documentUri: string): boolean {
  if (isPavraVirtualUrl(url)) return false;
  try {
    const target = new URL(url);
    return /^https?:$/.test(target.protocol) && target.origin !== new URL(documentUri).origin;
  } catch {
    return false;
  }
}

function inlinePavraDocumentHtml(text: string, contentType: string, uri: string): string {
  const isSvg = contentType === "image/svg+xml" || /\.svg(?:$|[?#])/i.test(uri);
  if (!isSvg) return text;
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;background:transparent">${text}</body></html>`;
}

function DocumentWebPreview(
  props: LoadHandlers & { readonly uri: string; readonly html?: string | null },
) {
  const headerInset = useContentTopInset();
  const gt = useGT();
  const isPavra = isPavraVirtualUrl(props.uri);
  const isPdf = isPdfPreviewUri(props.uri);
  const [loadProgress, setLoadProgress] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [linkedPdf, setLinkedPdf] = useState<string | null>(null);
  const [pavraDocument, setPavraDocument] = useState<
    | { readonly sourceUri: string; readonly html: string; readonly error: null }
    | { readonly sourceUri: string; readonly html: null; readonly error: string }
    | null
  >(null);
  // Android ends a load that failed as well.
  const failed = useRef(false);
  const handleLoadError = (url: string, description?: string) => {
    failed.current = true;
    setLoadProgress(0);
    setLoadError(description || gt`The file could not be rendered.`);
    // A page linked from the file can fail too, and must not reload the file.
    if (!url || url.split("#", 1)[0] === props.uri.split("#", 1)[0]) props.onLoadError?.();
  };
  const cutLoad = useCutWebViewLoad(handleLoadError);

  useHardwareBack(linkedPdf !== null, () => {
    setLinkedPdf(null);
    return true;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches *.pavra.invalid web documents over encrypted relay instead of letting WebView resolve *.pavra.invalid natively
  useEffect(() => {
    if (!isPavra || isPdf) return;
    const controller = new AbortController();
    void readPavraTextPreview(props.uri, controller.signal).then(
      ({ text, contentType }) => {
        if (controller.signal.aborted) return;
        setPavraDocument({
          sourceUri: props.uri,
          html: inlinePavraDocumentHtml(text, contentType, props.uri),
          error: null,
        });
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        setPavraDocument({
          sourceUri: props.uri,
          html: null,
          error: cause instanceof Error ? cause.message : "",
        });
      },
    );
    return () => controller.abort();
  }, [isPavra, isPdf, props.uri]);

  if (isPdf) {
    return (
      <View className="flex-1" style={{ paddingTop: headerInset }}>
        <PdfPreview uri={props.uri} />
      </View>
    );
  }

  const settledPavra = pavraDocument?.sourceUri === props.uri ? pavraDocument : null;
  if (isPavra && settledPavra === null) {
    return <FilePreviewLoading message={gt`Preparing preview...`} background="card" />;
  }
  const effectiveError =
    loadError ??
    (isPavra && settledPavra?.error !== null
      ? settledPavra?.error || gt`The file could not be rendered.`
      : null);
  const webSource = isPavra
    ? settledPavra?.html !== null && settledPavra?.html !== undefined
      ? { html: settledPavra.html, baseUrl: "about:blank" }
      : null
    : props.html == null
      ? { uri: props.uri }
      : { html: props.html, baseUrl: props.uri };

  return (
    <View className="relative flex-1 bg-card">
      {linkedPdf ? (
        <View className="flex-1" style={{ paddingTop: headerInset }}>
          <PdfPreview key={linkedPdf} uri={linkedPdf} />
          <SafeAreaView edges={["bottom"]} className="border-t border-border px-4 py-2">
            <ControlPill
              label={gt`Back to document`}
              variant="pill"
              onPress={() => setLinkedPdf(null)}
            />
          </SafeAreaView>
        </View>
      ) : null}
      <View className="flex-1" style={linkedPdf ? { display: "none" } : undefined}>
        {webSource !== null ? (
          <WebView
            source={webSource}
            // react-native-webview defaults to "never", which starts the page under the header.
            contentInsetAdjustmentBehavior="automatic"
            decelerationRate={webViewDecelerationRate}
            originWhitelist={["*"]}
            allowsBackForwardNavigationGestures
            allowsFullscreenVideo
            allowsInlineMediaPlayback
            setSupportMultipleWindows={false}
            onShouldStartLoadWithRequest={(request) => {
              if (request.isTopFrame !== false && isPdfPreviewUri(request.url)) {
                setLinkedPdf(request.url);
                return false;
              }
              if (isPavraVirtualUrl(request.url)) {
                return false;
              }
              if (request.isTopFrame !== false && isOtherSiteWebLink(request.url, props.uri)) {
                void tryOpenWebLink(request.url, "file-preview");
                return false;
              }
              if (isPavra) {
                return (
                  request.url === "about:blank" ||
                  request.url === "about:srcdoc" ||
                  request.isTopFrame === false
                );
              }
              return true;
            }}
            startInLoadingState
            onLoadProgress={(event) => {
              cutLoad.handleLoadProgress(event);
              setLoadProgress(event.nativeEvent.progress);
            }}
            onLoadStart={() => {
              cutLoad.handleLoadStart();
              failed.current = false;
              setLoadProgress(0.05);
              setLoadError(null);
            }}
            onLoad={(event) => {
              if (!event.nativeEvent.loading && !failed.current) props.onLoad?.();
            }}
            onLoadEnd={() => {
              cutLoad.handleLoadEnd();
              setLoadProgress(0);
            }}
            onError={(event) =>
              handleLoadError(event.nativeEvent.url, event.nativeEvent.description)
            }
            onHttpError={(event) => handleLoadError(event.nativeEvent.url)}
            renderLoading={() => (
              <View className="absolute inset-0 items-center justify-center bg-card">
                <AppActivityIndicator />
              </View>
            )}
            style={{ flex: 1, backgroundColor: "transparent" }}
          />
        ) : null}
        <View pointerEvents="box-none" className="absolute inset-x-0" style={{ top: headerInset }}>
          {loadProgress > 0 && loadProgress < 1 ? <LoadingStrip progress={loadProgress} /> : null}
          {effectiveError ? (
            <View className="border-b border-border bg-card px-4 py-2">
              <Text className="text-xs font-t3-bold text-foreground">
                <T>Preview failed</T>
              </Text>
              <Text className="mt-0.5 text-xs leading-snug text-foreground-muted">
                {effectiveError}
              </Text>
            </View>
          ) : null}
        </View>
      </View>
    </View>
  );
}
