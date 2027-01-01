import type { PavraSpaceHostContext } from "@t3tools/contracts/pavraSpace";
import {
  buildSandboxedSpaceDocument,
  createSpaceBridgePush,
  createSpaceBridgeResponse,
  parseSpaceBridgeRequest,
  sanitizeThemeCssVars,
  serializeInlineBootstrapJson,
} from "@t3tools/shared/pavra/interactiveSpace";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { useHtmlRenderTheme } from "../threads/HtmlRenderWebView";

const MIN_WEBVIEW_HEIGHT = 260;
const MAX_WEBVIEW_HEIGHT = 680;

function createBridgeToken(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    const bytes = new Uint8Array(18);
    cryptoObj.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  const partA = Math.random().toString(36).slice(2, 12);
  const partB = Math.random().toString(36).slice(2, 12);
  return `${Date.now().toString(36)}_${partA}${partB}`;
}

function injectHostMessage(view: WebView<object> | null, payload: unknown) {
  if (!view) return;
  const encoded = serializeInlineBootstrapJson(payload);
  view.injectJavaScript(`window.postMessage(${encoded}, "*"); true;`);
}

export interface InteractiveSpaceWebViewProps {
  readonly html: string;
  readonly title: string;
  readonly state: Readonly<Record<string, unknown>>;
  readonly context: PavraSpaceHostContext;
  readonly readOnly?: boolean;
  readonly onSetState?: (next: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly onPatchState?: (patch: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly onGetContext?: () => Promise<PavraSpaceHostContext>;
  readonly onRequestEdit?: (hint: string, details?: string) => void | Promise<void>;
}

export function InteractiveSpaceWebView(props: InteractiveSpaceWebViewProps) {
  const frameKey = `${props.readOnly === true ? "ro" : "rw"}:${props.html}`;
  return <SandboxedInteractiveSpaceWebView key={frameKey} {...props} />;
}

function SandboxedInteractiveSpaceWebView({
  html,
  title,
  state,
  context,
  readOnly = false,
  onSetState,
  onPatchState,
  onGetContext,
  onRequestEdit,
}: InteractiveSpaceWebViewProps) {
  const theme = useHtmlRenderTheme();
  const webViewRef = useRef<WebView<object>>(null);
  const [bridgeToken] = useState(createBridgeToken);
  const [height, setHeight] = useState(360);
  const [wrappedHtml] = useState(() =>
    buildSandboxedSpaceDocument({
      html,
      bridgeToken,
      initialContext: context,
      initialState: state,
      themeCssVars: sanitizeThemeCssVars(theme.variables),
      platform: "mobile",
      readOnly,
    }),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes live context updates into the already-loaded sandboxed WebView
  useEffect(() => {
    injectHostMessage(
      webViewRef.current,
      createSpaceBridgePush({
        bridgeToken,
        kind: "context_update",
        payload: context,
      }),
    );
  }, [bridgeToken, context]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs mobile theme variables into the sandboxed WebView when appearance changes
  useEffect(() => {
    injectHostMessage(
      webViewRef.current,
      createSpaceBridgePush({
        bridgeToken,
        kind: "theme_update",
        payload: sanitizeThemeCssVars(theme.variables),
      }),
    );
  }, [bridgeToken, theme]);

  const reply = (requestId: string | undefined, ok: boolean, result?: unknown, error?: string) => {
    if (!requestId) return;
    injectHostMessage(
      webViewRef.current,
      createSpaceBridgeResponse({
        bridgeToken,
        requestId,
        ok,
        ...(result !== undefined ? { result } : {}),
        ...(error !== undefined ? { error } : {}),
      }),
    );
  };

  const handleMessage = (event: WebViewMessageEvent) => {
    const req = parseSpaceBridgeRequest(event.nativeEvent.data, bridgeToken);
    if (!req) return;

    if (req.kind === "ready") {
      injectHostMessage(
        webViewRef.current,
        createSpaceBridgePush({
          bridgeToken,
          kind: "theme_update",
          payload: sanitizeThemeCssVars(theme.variables),
        }),
      );
      injectHostMessage(
        webViewRef.current,
        createSpaceBridgePush({
          bridgeToken,
          kind: "context_update",
          payload: context,
        }),
      );
      return;
    }

    if (req.kind === "height") {
      const nextHeight =
        req.payload &&
        typeof req.payload === "object" &&
        "height" in req.payload &&
        typeof (req.payload as { height?: unknown }).height === "number"
          ? (req.payload as { height: number }).height
          : NaN;
      if (Number.isFinite(nextHeight)) {
        setHeight(
          Math.max(MIN_WEBVIEW_HEIGHT, Math.min(MAX_WEBVIEW_HEIGHT, Math.ceil(nextHeight))),
        );
      }
      return;
    }

    if (req.kind === "getState") {
      reply(req.requestId, true, state);
      return;
    }

    if (req.kind === "getContext") {
      if (!onGetContext || readOnly) {
        reply(req.requestId, true, context);
        return;
      }
      void onGetContext().then(
        (ctx) => reply(req.requestId, true, ctx),
        (err) =>
          reply(
            req.requestId,
            false,
            undefined,
            err instanceof Error ? err.message : "Could not load context.",
          ),
      );
      return;
    }

    if (req.kind === "setState") {
      if (readOnly || !onSetState) {
        reply(req.requestId, false, undefined, "Read-only preview cannot persist state.");
        return;
      }
      if (!req.payload || typeof req.payload !== "object" || Array.isArray(req.payload)) {
        reply(req.requestId, false, undefined, "State must be a plain object.");
        return;
      }
      void onSetState(req.payload as Record<string, unknown>).then(
        (saved) => reply(req.requestId, true, saved),
        (err) =>
          reply(
            req.requestId,
            false,
            undefined,
            err instanceof Error ? err.message : "Could not save state.",
          ),
      );
      return;
    }

    if (req.kind === "patchState") {
      if (readOnly || !onPatchState) {
        reply(req.requestId, false, undefined, "Read-only preview cannot persist state.");
        return;
      }
      if (!req.payload || typeof req.payload !== "object" || Array.isArray(req.payload)) {
        reply(req.requestId, false, undefined, "Patch must be a plain object.");
        return;
      }
      void onPatchState(req.payload as Record<string, unknown>).then(
        (saved) => reply(req.requestId, true, saved),
        (err) =>
          reply(
            req.requestId,
            false,
            undefined,
            err instanceof Error ? err.message : "Could not update state.",
          ),
      );
      return;
    }

    if (req.kind === "requestEdit") {
      if (readOnly || !onRequestEdit) {
        reply(req.requestId, false, undefined, "Read-only preview cannot request edits.");
        return;
      }
      const payload =
        req.payload && typeof req.payload === "object"
          ? (req.payload as { hint?: unknown; details?: unknown })
          : null;
      const hint = typeof payload?.hint === "string" ? payload.hint.trim().slice(0, 400) : "";
      const rawDetails =
        typeof payload?.details === "string" ? payload.details.trim().slice(0, 1200) : "";
      const details = rawDetails || undefined;
      if (!hint) {
        reply(req.requestId, false, undefined, "Provide an edit hint.");
        return;
      }
      void Promise.resolve(onRequestEdit(hint, details)).then(
        () => reply(req.requestId, true, { ok: true }),
        (err) =>
          reply(
            req.requestId,
            false,
            undefined,
            err instanceof Error ? err.message : "Could not open editor.",
          ),
      );
    }
  };

  return (
    <View
      style={{ height, overflow: "hidden", borderRadius: 12 }}
      className="w-full border border-border-subtle bg-card"
    >
      <WebView<object>
        ref={webViewRef}
        accessibilityLabel={title}
        source={{ html: wrappedHtml, baseUrl: "about:blank" }}
        originWhitelist={["about:blank"]}
        onShouldStartLoadWithRequest={(req) => req.url === "about:blank"}
        setSupportMultipleWindows={false}
        javaScriptEnabled
        domStorageEnabled={false}
        thirdPartyCookiesEnabled={false}
        sharedCookiesEnabled={false}
        allowFileAccess={false}
        allowUniversalAccessFromFileURLs={false}
        style={{ flex: 1, backgroundColor: "transparent" }}
        nestedScrollEnabled
        onMessage={handleMessage}
      />
    </View>
  );
}
