import type { PavraSpaceHostContext } from "@t3tools/contracts/pavraSpace";
import {
  buildSandboxedSpaceDocument,
  createSpaceBridgePush,
  createSpaceBridgeResponse,
  parseSpaceBridgeRequest,
  sanitizeThemeCssVars,
} from "@t3tools/shared/pavra/interactiveSpace";
import { useEffect, useRef, useState } from "react";
import { cn } from "~/lib/utils";

const THEME_CSS_VAR_NAMES = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--muted",
  "--muted-foreground",
  "--border",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--destructive-foreground",
  "--ring",
  "--radius",
] as const;

const MIN_FRAME_HEIGHT = 260;
const MAX_FRAME_HEIGHT = 760;

function readDocumentThemeVars(): Record<string, string> {
  if (typeof window === "undefined" || typeof document === "undefined") return {};
  const computed = window.getComputedStyle(document.documentElement);
  const raw: Record<string, string> = {};
  for (const name of THEME_CSS_VAR_NAMES) {
    const val = computed.getPropertyValue(name).trim();
    if (val) raw[name] = val;
  }
  return sanitizeThemeCssVars(raw);
}

function createBridgeToken(): string {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(18);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
}

export interface InteractiveSpaceFrameProps {
  readonly html: string;
  readonly title: string;
  readonly state: Readonly<Record<string, unknown>>;
  readonly context: PavraSpaceHostContext;
  readonly readOnly?: boolean;
  readonly className?: string;
  readonly onSetState?: (next: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly onPatchState?: (patch: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly onGetContext?: () => Promise<PavraSpaceHostContext>;
  readonly onRequestEdit?: (hint: string, details?: string) => void | Promise<void>;
}

export function InteractiveSpaceFrame(props: InteractiveSpaceFrameProps) {
  // Remount with a fresh per-mount bridgeToken whenever the guest HTML or readOnly mode changes
  // so live state/context updates push over the bridge without reloading the sandboxed iframe.
  const frameKey = `${props.readOnly === true ? "ro" : "rw"}:${props.html}`;
  return <SandboxedInteractiveSpaceIframe key={frameKey} {...props} />;
}

function SandboxedInteractiveSpaceIframe({
  html,
  title,
  state,
  context,
  readOnly = false,
  className,
  onSetState,
  onPatchState,
  onGetContext,
  onRequestEdit,
}: InteractiveSpaceFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const loadCountRef = useRef(0);
  const bridgeInvalidatedRef = useRef(false);
  const [bridgeToken] = useState(createBridgeToken);
  const [srcDoc] = useState(() =>
    buildSandboxedSpaceDocument({
      html,
      bridgeToken,
      initialContext: context,
      initialState: state,
      themeCssVars: readDocumentThemeVars(),
      platform: "web",
      readOnly,
    }),
  );
  const [height, setHeight] = useState(380);

  const latestRef = useRef({
    state,
    context,
    readOnly,
    onSetState,
    onPatchState,
    onGetContext,
    onRequestEdit,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps bridge message handler bound to the newest state/context/callbacks without re-registering the window listener
  useEffect(() => {
    latestRef.current = {
      state,
      context,
      readOnly,
      onSetState,
      onPatchState,
      onGetContext,
      onRequestEdit,
    };
  }, [state, context, readOnly, onSetState, onPatchState, onGetContext, onRequestEdit]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes live host context changes into the sandboxed iframe
  useEffect(() => {
    if (bridgeInvalidatedRef.current) return;
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(
      createSpaceBridgePush({
        bridgeToken,
        kind: "context_update",
        payload: context,
      }),
      "*",
    );
  }, [bridgeToken, context]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs root theme CSS variables into the sandboxed iframe when host theme changes
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const pushTheme = () => {
      if (bridgeInvalidatedRef.current) return;
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      win.postMessage(
        createSpaceBridgePush({
          bridgeToken,
          kind: "theme_update",
          payload: readDocumentThemeVars(),
        }),
        "*",
      );
    };
    const observer = new MutationObserver(pushTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
    return () => observer.disconnect();
  }, [bridgeToken]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers and cleans up the per-mount postMessage bridge listener
  useEffect(() => {
    const reply = (
      requestId: string | undefined,
      ok: boolean,
      result?: unknown,
      error?: string,
    ) => {
      if (!requestId || bridgeInvalidatedRef.current) return;
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      win.postMessage(
        createSpaceBridgeResponse({
          bridgeToken,
          requestId,
          ok,
          ...(result !== undefined ? { result } : {}),
          ...(error !== undefined ? { error } : {}),
        }),
        "*",
      );
    };

    const handleMessage = (event: MessageEvent) => {
      if (bridgeInvalidatedRef.current) return;
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin || event.source !== frameWin) return;
      const req = parseSpaceBridgeRequest(event.data, bridgeToken);
      if (!req) return;

      if (req.kind === "ready") {
        frameWin.postMessage(
          createSpaceBridgePush({
            bridgeToken,
            kind: "theme_update",
            payload: readDocumentThemeVars(),
          }),
          "*",
        );
        frameWin.postMessage(
          createSpaceBridgePush({
            bridgeToken,
            kind: "context_update",
            payload: latestRef.current.context,
          }),
          "*",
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
          setHeight(Math.max(MIN_FRAME_HEIGHT, Math.min(MAX_FRAME_HEIGHT, Math.ceil(nextHeight))));
        }
        return;
      }

      if (req.kind === "getState") {
        reply(req.requestId, true, latestRef.current.state);
        return;
      }

      if (req.kind === "getContext") {
        const fetcher = latestRef.current.onGetContext;
        if (!fetcher || latestRef.current.readOnly) {
          reply(req.requestId, true, latestRef.current.context);
          return;
        }
        void fetcher().then(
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
        if (latestRef.current.readOnly || !latestRef.current.onSetState) {
          reply(req.requestId, false, undefined, "Read-only preview cannot persist state.");
          return;
        }
        if (!req.payload || typeof req.payload !== "object" || Array.isArray(req.payload)) {
          reply(req.requestId, false, undefined, "State must be a plain object.");
          return;
        }
        void latestRef.current.onSetState(req.payload as Record<string, unknown>).then(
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
        if (latestRef.current.readOnly || !latestRef.current.onPatchState) {
          reply(req.requestId, false, undefined, "Read-only preview cannot persist state.");
          return;
        }
        if (!req.payload || typeof req.payload !== "object" || Array.isArray(req.payload)) {
          reply(req.requestId, false, undefined, "Patch must be a plain object.");
          return;
        }
        void latestRef.current.onPatchState(req.payload as Record<string, unknown>).then(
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
        if (latestRef.current.readOnly || !latestRef.current.onRequestEdit) {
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
        void Promise.resolve(latestRef.current.onRequestEdit(hint, details)).then(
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

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [bridgeToken]);

  const handleFrameLoad = () => {
    loadCountRef.current += 1;
    // A second load event for the same immutable srcDoc indicates self-navigation or reload;
    // invalidate the per-mount host bridge until a legitimate srcDoc update remounts the frame.
    if (loadCountRef.current > 1) {
      bridgeInvalidatedRef.current = true;
    }
  };

  return (
    <iframe
      ref={iframeRef}
      title={title}
      sandbox="allow-scripts"
      srcDoc={srcDoc}
      referrerPolicy="no-referrer"
      onLoad={handleFrameLoad}
      style={{ height }}
      className={cn("block w-full rounded-xl border border-border/70 bg-background", className)}
    />
  );
}
