import {
  PAVRA_SPACE_APP_MAX_BYTES,
  type PavraSpaceHostContext,
} from "@t3tools/contracts/pavraSpace";

export const PAVRA_SPACE_BRIDGE_PROTOCOL = "pavra-space-v1" as const;

export const PAVRA_SPACE_STRICT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

export interface SpaceBridgeRequestMessage {
  readonly protocol: typeof PAVRA_SPACE_BRIDGE_PROTOCOL;
  readonly bridgeToken: string;
  readonly direction: "toHost";
  readonly requestId?: string;
  readonly kind:
    | "ready"
    | "height"
    | "getState"
    | "setState"
    | "patchState"
    | "getContext"
    | "requestEdit";
  readonly payload?: unknown;
}

export interface SpaceBridgeResponseMessage {
  readonly protocol: typeof PAVRA_SPACE_BRIDGE_PROTOCOL;
  readonly bridgeToken: string;
  readonly direction: "toGuest";
  readonly kind: "response";
  readonly requestId: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

export interface SpaceBridgePushMessage {
  readonly protocol: typeof PAVRA_SPACE_BRIDGE_PROTOCOL;
  readonly bridgeToken: string;
  readonly direction: "toGuest";
  readonly kind: "context_update" | "theme_update";
  readonly payload: unknown;
}

export interface BuildSandboxedSpaceDocumentInput {
  readonly html: string;
  readonly bridgeToken: string;
  readonly initialContext: PavraSpaceHostContext;
  readonly initialState?: Readonly<Record<string, unknown>> | undefined;
  readonly themeCssVars?: Readonly<Record<string, string>> | undefined;
  readonly platform: "web" | "mobile";
  readonly readOnly?: boolean | undefined;
}

/**
 * Safely encodes JSON for embedding inside an inline `<script>` tag so `</script>`,
 * `<!--`, `-->`, and Unicode line separators can never break out of the script element.
 */
export function serializeInlineBootstrapJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

const SAFE_CSS_VAR_NAME = /^--[a-zA-Z0-9_-]{1,64}$/u;
const DANGEROUS_CSS_VALUE = /<\/style|url\s*\(|@import|expression\s*\(|[;{}<>]/iu;

export function sanitizeThemeCssVars(
  themeCssVars: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!themeCssVars) return out;
  for (const [name, rawValue] of Object.entries(themeCssVars)) {
    if (!SAFE_CSS_VAR_NAME.test(name)) continue;
    if (typeof rawValue !== "string") continue;
    const value = rawValue.trim();
    if (!value || value.length > 160 || DANGEROUS_CSS_VALUE.test(value)) continue;
    out[name] = value;
  }
  return out;
}

function renderThemeVarsCss(vars: Readonly<Record<string, string>>): string {
  const entries = Object.entries(vars);
  if (entries.length === 0) return "";
  return `:root {\n${entries.map(([k, v]) => `  ${k}: ${v};`).join("\n")}\n}`;
}

/**
 * Strips `<base ...>`, `<meta http-equiv="refresh" ...>`, and `<meta http-equiv="content-security-policy" ...>`
 * tags (regardless of casing, attribute ordering, quoting, or whitespace) from untrusted guest HTML.
 */
export function sanitizeInteractiveSpaceHtml(rawHtml: string): string {
  if (!rawHtml) return "";
  let cleaned = rawHtml.replaceAll("\u0000", "");
  // Strip any <base ...> tags (including self-closing or multiline).
  cleaned = cleaned.replace(/<\s*base\b[^>]*>/giu, "");
  // Inspect every <meta ...> tag and strip refresh or content-security-policy directives.
  cleaned = cleaned.replace(/<\s*meta\b[^>]*>/giu, (tag) => {
    const httpEquivMatch = /\bhttp-equiv\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s/>]+))/iu.exec(tag);
    const equiv = (httpEquivMatch?.[1] ?? httpEquivMatch?.[2] ?? httpEquivMatch?.[3] ?? "")
      .trim()
      .toLowerCase();
    if (equiv === "refresh" || equiv === "content-security-policy") {
      return "";
    }
    return tag;
  });
  return cleaned;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function validateInteractiveSpaceHtml(rawHtml: string):
  | {
      readonly ok: true;
      readonly html: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    } {
  if (typeof rawHtml !== "string") return { ok: false, reason: "HTML must be a string." };
  if (rawHtml.includes("\u0000")) return { ok: false, reason: "HTML cannot contain NUL bytes." };
  const trimmed = rawHtml.trim();
  if (!trimmed) return { ok: false, reason: "HTML cannot be empty." };
  if (utf8ByteLength(trimmed) > PAVRA_SPACE_APP_MAX_BYTES) {
    return { ok: false, reason: "Interactive space HTML exceeds the 128 KiB limit." };
  }
  return { ok: true, html: trimmed };
}

/**
 * Extracts a fenced ```` ```pavra-app ```` block from a final Space Editor reply.
 * Optional first-line `<!-- summary: ... -->` comment provides a human summary.
 */
export function extractPavraAppBlock(text: string): {
  readonly html: string;
  readonly summary?: string;
} | null {
  const match = /^\x60{3}pavra-app[ \t]*\r?\n([\s\S]+?)\r?\n\x60{3}[ \t]*\r?$/mu.exec(text);
  const rawBody = match?.[1];
  if (!rawBody) return null;
  const checked = validateInteractiveSpaceHtml(rawBody);
  if (!checked.ok) return null;
  let html = checked.html;
  let summary: string | undefined;
  const summaryMatch = /^<!--\s*summary\s*:\s*([^\r\n]{1,280}?)\s*-->\s*\r?\n?/iu.exec(html);
  if (summaryMatch?.[1]) {
    summary = summaryMatch[1].trim().slice(0, 280);
    const rest = html.slice(summaryMatch[0].length).trim();
    if (rest) html = rest;
  }
  return summary ? { html, summary } : { html };
}

function splitUserHtmlDocument(sanitizedHtml: string): {
  readonly headContent: string;
  readonly bodyContent: string;
  readonly bodyAttrs: string;
} {
  const headMatch = /<\s*head\b[^>]*>([\s\S]*?)<\s*\/\s*head\s*>/iu.exec(sanitizedHtml);
  const bodyMatch = /<\s*body\b([^>]*)>([\s\S]*?)<\s*\/\s*body\s*>/iu.exec(sanitizedHtml);
  if (headMatch || bodyMatch) {
    let bodyContent = bodyMatch?.[2] ?? sanitizedHtml;
    if (!bodyMatch && headMatch) {
      bodyContent = sanitizedHtml
        .replace(/<!doctype\b[^>]*>/giu, "")
        .replace(/<\s*\/?\s*html\b[^>]*>/giu, "")
        .replace(headMatch[0], "");
    }
    return {
      headContent: headMatch?.[1] ?? "",
      bodyContent,
      bodyAttrs: bodyMatch?.[1]?.trim() ?? "",
    };
  }
  const strippedOuter = sanitizedHtml
    .replace(/<!doctype\b[^>]*>/giu, "")
    .replace(/<\s*\/?\s*html\b[^>]*>/giu, "");
  return {
    headContent: "",
    bodyContent: strippedOuter,
    bodyAttrs: "",
  };
}

/**
 * Wraps untrusted Interactive Live Space HTML inside a strict-CSP document with a frozen
 * `window.pavraSpace` SDK bridged via per-mount `bridgeToken` and `pavra-space-v1` protocol.
 */
export function buildSandboxedSpaceDocument(input: BuildSandboxedSpaceDocumentInput): string {
  const sanitized = sanitizeInteractiveSpaceHtml(input.html);
  const { headContent, bodyContent } = splitUserHtmlDocument(sanitized);
  const safeVars = sanitizeThemeCssVars(input.themeCssVars);
  const bootstrapPayload = serializeInlineBootstrapJson({
    protocol: PAVRA_SPACE_BRIDGE_PROTOCOL,
    bridgeToken: input.bridgeToken,
    platform: input.platform,
    readOnly: input.readOnly === true,
    initialContext: input.initialContext,
    initialState: input.initialState ?? {},
  });

  const bridgeScript = `(function(){
  "use strict";
  var cfg = ${bootstrapPayload};
  var TOKEN = cfg.bridgeToken;
  var PROTOCOL = cfg.protocol;
  var PLATFORM = cfg.platform;
  var READ_ONLY = Boolean(cfg.readOnly);
  var currentContext = cfg.initialContext;
  var localState = (cfg.initialState && typeof cfg.initialState === "object" && !Array.isArray(cfg.initialState)) ? Object.assign({}, cfg.initialState) : {};
  var listeners = new Set();
  var pending = new Map();
  var seq = 0;

  function cloneJson(v) {
    try { return JSON.parse(JSON.stringify(v)); } catch (_) { return v; }
  }

  function applyThemeVars(vars) {
    if (!vars || typeof vars !== "object") return;
    var root = document.documentElement;
    if (!root) return;
    var keys = Object.keys(vars);
    for (var i = 0; i < keys.length; i += 1) {
      var k = keys[i];
      var v = vars[k];
      if (typeof k === "string" && /^--[a-zA-Z0-9_-]{1,64}$/.test(k) && typeof v === "string" && v.length <= 160) {
        root.style.setProperty(k, v);
      }
    }
  }

  function postToHost(msg) {
    var envelope = Object.assign({ protocol: PROTOCOL, bridgeToken: TOKEN, direction: "toHost" }, msg);
    if (PLATFORM === "mobile") {
      if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") {
        window.ReactNativeWebView.postMessage(JSON.stringify(envelope));
      }
      return;
    }
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(envelope, "*");
    }
  }

  function requestHost(kind, payload) {
    return new Promise(function(resolve, reject) {
      seq += 1;
      var requestId = "req_" + String(seq) + "_" + Math.random().toString(36).slice(2, 10);
      var timer = setTimeout(function() {
        pending.delete(requestId);
        reject(new Error("Host request timed out."));
      }, 15000);
      pending.set(requestId, { resolve: resolve, reject: reject, timer: timer });
      postToHost({ kind: kind, requestId: requestId, payload: payload });
    });
  }

  function handleHostMessage(raw) {
    var msg = raw;
    if (typeof msg === "string") {
      try { msg = JSON.parse(msg); } catch (_) { return; }
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.protocol !== PROTOCOL || msg.bridgeToken !== TOKEN || msg.direction !== "toGuest") return;
    if (msg.kind === "response" && typeof msg.requestId === "string") {
      var entry = pending.get(msg.requestId);
      if (!entry) return;
      pending.delete(msg.requestId);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(typeof msg.error === "string" ? msg.error : "Host request failed."));
      return;
    }
    if (msg.kind === "context_update" && msg.payload && typeof msg.payload === "object") {
      currentContext = msg.payload;
      listeners.forEach(function(cb) {
        try { cb(cloneJson(currentContext)); } catch (_) {}
      });
      return;
    }
    if (msg.kind === "theme_update" && msg.payload && typeof msg.payload === "object") {
      applyThemeVars(msg.payload);
    }
  }

  window.addEventListener("message", function(event) {
    handleHostMessage(event.data);
  });

  var sdk = Object.freeze({
    getState: function() {
      if (READ_ONLY) return Promise.resolve(cloneJson(localState));
      return requestHost("getState", undefined).then(function(res) {
        if (res && typeof res === "object" && !Array.isArray(res)) localState = cloneJson(res);
        return cloneJson(localState);
      });
    },
    setState: function(next) {
      if (!next || typeof next !== "object" || Array.isArray(next)) {
        return Promise.reject(new Error("State must be a plain object."));
      }
      if (READ_ONLY) {
        localState = cloneJson(next);
        return Promise.resolve(cloneJson(localState));
      }
      return requestHost("setState", next).then(function(res) {
        if (res && typeof res === "object" && !Array.isArray(res)) localState = cloneJson(res);
        return cloneJson(localState);
      });
    },
    patchState: function(patch) {
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        return Promise.reject(new Error("Patch must be a plain object."));
      }
      if (READ_ONLY) {
        var merged = Object.assign({}, localState);
        var keys = Object.keys(patch);
        for (var i = 0; i < keys.length; i += 1) {
          var k = keys[i];
          if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
          if (patch[k] === null || patch[k] === undefined) delete merged[k];
          else merged[k] = cloneJson(patch[k]);
        }
        localState = merged;
        return Promise.resolve(cloneJson(localState));
      }
      return requestHost("patchState", patch).then(function(res) {
        if (res && typeof res === "object" && !Array.isArray(res)) localState = cloneJson(res);
        return cloneJson(localState);
      });
    },
    getContext: function() {
      if (READ_ONLY) return Promise.resolve(cloneJson(currentContext));
      return requestHost("getContext", undefined).then(function(res) {
        if (res && typeof res === "object") currentContext = res;
        return cloneJson(currentContext);
      });
    },
    onContextUpdate: function(cb) {
      if (typeof cb !== "function") return function() {};
      listeners.add(cb);
      return function() { listeners.delete(cb); };
    },
    requestEdit: function(hint, details) {
      if (READ_ONLY) return Promise.reject(new Error("Read-only preview cannot request edits."));
      if (typeof hint !== "string" || !hint.trim()) {
        return Promise.reject(new Error("Provide a short edit hint."));
      }
      return requestHost("requestEdit", {
        hint: hint.trim().slice(0, 400),
        details: typeof details === "string" ? details.trim().slice(0, 1200) : undefined
      });
    }
  });

  Object.defineProperty(window, "pavraSpace", {
    value: sdk,
    writable: false,
    configurable: false,
    enumerable: true
  });

  var lastHeight = 0;
  function reportHeight() {
    var docEl = document.documentElement;
    var body = document.body;
    var next = Math.max(
      docEl ? docEl.scrollHeight : 0,
      body ? body.scrollHeight : 0
    );
    if (next > 0 && Math.abs(next - lastHeight) >= 4) {
      lastHeight = next;
      postToHost({ kind: "height", payload: { height: next } });
    }
  }

  function initObservers() {
    postToHost({ kind: "ready" });
    reportHeight();
    if (typeof ResizeObserver === "function") {
      var ro = new ResizeObserver(reportHeight);
      if (document.documentElement) ro.observe(document.documentElement);
      if (document.body) ro.observe(document.body);
    }
    window.addEventListener("resize", reportHeight);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initObservers, { once: true });
  } else {
    initObservers();
  }
})();`;

  const themeCss = renderThemeVarsCss(safeVars);
  const baseStyle = `${themeCss}
html, body {
  margin: 0;
  padding: 0;
  background: var(--background, #ffffff);
  color: var(--foreground, #111827);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  box-sizing: border-box;
}
*, *::before, *::after { box-sizing: inherit; }`;

  // IMPORTANT: The strict CSP meta tag MUST be the very first tag inside <head>.
  return `<!doctype html>
<html>
<head><meta http-equiv="Content-Security-Policy" content="${PAVRA_SPACE_STRICT_CSP}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1"><style id="pavra-space-base-style">${baseStyle}</style><script>${bridgeScript}</script>${headContent}</head>
<body>${bodyContent}</body>
</html>`;
}

const VALID_GUEST_KINDS = new Set([
  "ready",
  "height",
  "getState",
  "setState",
  "patchState",
  "getContext",
  "requestEdit",
]);

export function parseSpaceBridgeRequest(
  raw: unknown,
  expectedBridgeToken: string,
): SpaceBridgeRequestMessage | null {
  let msg = raw;
  if (typeof msg === "string") {
    try {
      msg = JSON.parse(msg);
    } catch {
      return null;
    }
  }
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return null;
  const obj = msg as Record<string, unknown>;
  if (obj.protocol !== PAVRA_SPACE_BRIDGE_PROTOCOL) return null;
  if (obj.bridgeToken !== expectedBridgeToken) return null;
  if (obj.direction !== "toHost") return null;
  if (typeof obj.kind !== "string" || !VALID_GUEST_KINDS.has(obj.kind)) return null;
  if (obj.requestId !== undefined && typeof obj.requestId !== "string") return null;
  return {
    protocol: PAVRA_SPACE_BRIDGE_PROTOCOL,
    bridgeToken: expectedBridgeToken,
    direction: "toHost",
    ...(typeof obj.requestId === "string" ? { requestId: obj.requestId } : {}),
    kind: obj.kind as SpaceBridgeRequestMessage["kind"],
    ...(obj.payload !== undefined ? { payload: obj.payload } : {}),
  };
}

export function createSpaceBridgeResponse(input: {
  readonly bridgeToken: string;
  readonly requestId: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}): SpaceBridgeResponseMessage {
  return {
    protocol: PAVRA_SPACE_BRIDGE_PROTOCOL,
    bridgeToken: input.bridgeToken,
    direction: "toGuest",
    kind: "response",
    requestId: input.requestId,
    ok: input.ok,
    ...(input.result !== undefined ? { result: input.result } : {}),
    ...(input.error !== undefined ? { error: input.error } : {}),
  };
}

export function createSpaceBridgePush(input: {
  readonly bridgeToken: string;
  readonly kind: "context_update" | "theme_update";
  readonly payload: unknown;
}): SpaceBridgePushMessage {
  return {
    protocol: PAVRA_SPACE_BRIDGE_PROTOCOL,
    bridgeToken: input.bridgeToken,
    direction: "toGuest",
    kind: input.kind,
    payload: input.payload,
  };
}
