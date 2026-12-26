import { pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

type ShouldStartLoad = (request: { url: string; isTopFrame?: boolean }) => boolean;

interface LoadHandlers {
  readonly onLoadStart: () => void;
  readonly onLoadProgress: (event: { nativeEvent: { progress: number; url: string } }) => void;
  readonly onLoadEnd: () => void;
}

const webView = vi.hoisted(() => ({
  shouldStartLoad: null as ShouldStartLoad | null,
  load: null as LoadHandlers | null,
  sources: [] as Array<{
    readonly uri?: string;
    readonly html?: string;
    readonly baseUrl?: string;
  }>,
  readPavraTextPreview: vi.fn(),
}));
const platform = vi.hoisted(() => ({ OS: "android" }));
const openURL = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("react-native", () => {
  const Slot = (props: { readonly children?: ReactNode }) => <div>{props.children}</div>;
  return {
    View: Slot,
    Text: Slot,
    Platform: platform,
    Linking: { openURL },
  };
});
vi.mock("expo-file-system", () => ({ File: vi.fn() }));
vi.mock("react-native-webview", () => ({
  WebView: (
    props: LoadHandlers & {
      readonly source?: {
        readonly uri?: string;
        readonly html?: string;
        readonly baseUrl?: string;
      };
      readonly onShouldStartLoadWithRequest: ShouldStartLoad;
    },
  ) => {
    if (props.source) webView.sources.push(props.source);
    webView.shouldStartLoad = props.onShouldStartLoadWithRequest;
    webView.load = props;
    return null;
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { readonly children?: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/ui/LoadingStrip", () => ({ LoadingStrip: () => null }));
vi.mock("../../components/ui/ControlPill", () => ({ ControlPill: () => null }));
vi.mock("../../components/PdfPreview", () => ({ PdfPreview: () => null }));
vi.mock("../../components/ui/useBarInset", () => ({ useContentTopInset: () => 0 }));
vi.mock("../../lib/backHandler", () => ({ useHardwareBack: () => {} }));
vi.mock("../../lib/attachmentDownload", () => ({ downloadAttachmentForPreview: vi.fn() }));
vi.mock("../../lib/pavraMedia", () => ({
  readPavraTextPreview: (...args: ReadonlyArray<unknown>) => webView.readPavraTextPreview(...args),
}));
vi.mock("./FilePreviewFeedback", () => ({ FilePreviewLoading: () => null }));

import { WorkspaceFileWebPreview } from "./WorkspaceFileWebPreview";

it("hands top-frame links to other sites to the system browser", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });
  const documentUri = "http://192.168.1.20:3773/api/assets/abc/report.html?token=t";
  act(() => root.render(<WorkspaceFileWebPreview uri={documentUri} />));
  const shouldStartLoad = webView.shouldStartLoad!;

  expect(shouldStartLoad({ url: "https://example.com/", isTopFrame: true })).toBe(false);
  await act(async () => {});
  expect(openURL).toHaveBeenCalledWith("https://example.com/");

  openURL.mockClear();
  const sameServer = "http://192.168.1.20:3773/api/assets/abc/other.html?token=t";
  expect(shouldStartLoad({ url: sameServer, isTopFrame: true })).toBe(true);
  expect(shouldStartLoad({ url: `${documentUri}#bottom`, isTopFrame: true })).toBe(true);
  expect(openURL).not.toHaveBeenCalled();
});

it("loads *.pavra.invalid HTML previews inline over Pavra relay without passing *.pavra.invalid to WebView", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  webView.sources.length = 0;
  webView.shouldStartLoad = null;
  openURL.mockClear();
  const pavraOrigin = pavraRelayOrigin("wss://relay.example.test", new Uint8Array(32).fill(11));
  const pavraHtmlUri = `${pavraOrigin}/api/assets/tok/report.html`;
  webView.readPavraTextPreview.mockReset().mockResolvedValue({
    text: "<h1>Relay report</h1>",
    contentType: "text/html",
  });

  const root = createRoot(document.createElement("div"));
  onTestFinished(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  await act(async () => root.render(<WorkspaceFileWebPreview uri={pavraHtmlUri} />));

  expect(webView.readPavraTextPreview).toHaveBeenCalledWith(pavraHtmlUri, expect.any(AbortSignal));
  expect(webView.sources).toEqual([{ html: "<h1>Relay report</h1>", baseUrl: "about:blank" }]);
  expect(webView.sources.every((source) => !source.uri?.includes("pavra.invalid"))).toBe(true);
  expect(
    webView.shouldStartLoad!({ url: `${pavraOrigin}/api/assets/tok/other.html`, isTopFrame: true }),
  ).toBe(false);
  expect(openURL).not.toHaveBeenCalled();
});

it("reports a page that iOS cut while it loaded, but no page that finished", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  platform.OS = "ios";
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => {
    act(() => root.unmount());
    platform.OS = "android";
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const url = "http://192.168.1.20:3773/api/assets/abc/report.html?token=t";
  const onLoadError = vi.fn();
  act(() => root.render(<WorkspaceFileWebPreview uri={url} onLoadError={onLoadError} />));
  const progress = (value: number) =>
    webView.load!.onLoadProgress({ nativeEvent: { progress: value, url } });

  act(() => {
    webView.load!.onLoadStart();
    progress(0.5);
    progress(1);
    webView.load!.onLoadEnd();
  });
  // A frame that the finished page adds later.
  act(() => progress(1));
  act(() => vi.advanceTimersByTime(5_000));
  expect(onLoadError).not.toHaveBeenCalled();

  act(() => {
    webView.load!.onLoadStart();
    // The page changes its own address while it loads.
    webView.load!.onLoadEnd();
    progress(1);
  });
  act(() => vi.advanceTimersByTime(5_000));
  expect(onLoadError).toHaveBeenCalledTimes(1);
});
