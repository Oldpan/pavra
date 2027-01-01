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

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  tab: "\t",
  newline: "\n",
  nbsp: " ",
  colon: ":",
  semi: ";",
  equals: "=",
  sol: "/",
  bsol: "\\",
  num: "#",
  percnt: "%",
  dash: "-",
  hyphen: "-",
};

/**
 * Decodes numeric (`&#114;`, `&#x72;`, with optional trailing semicolon) and common named HTML
 * character references so entity-obfuscated attribute names/values cannot evade inspection.
 */
export function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input
    .replace(
      /&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z][a-zA-Z0-9]{1,31}));?/gu,
      (full, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
        if (hex !== undefined || dec !== undefined) {
          const codePoint =
            hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec!, 10);
          if (
            !Number.isFinite(codePoint) ||
            codePoint <= 0 ||
            codePoint > 0x10ffff ||
            (codePoint >= 0xd800 && codePoint <= 0xdfff)
          ) {
            return "\ufffd";
          }
          try {
            return String.fromCodePoint(codePoint);
          } catch {
            return "\ufffd";
          }
        }
        if (named !== undefined) {
          const mapped = NAMED_HTML_ENTITIES[named.toLowerCase()];
          if (mapped !== undefined) return mapped;
        }
        return full;
      },
    )
    .replaceAll("\u0000", "");
}

export interface ParsedHtmlAttribute {
  readonly name: string;
  readonly value: string;
  readonly hasValue: boolean;
}

export interface ParsedHtmlTag {
  readonly tagName: string;
  readonly isClosing: boolean;
  readonly selfClosing: boolean;
  readonly attrs: readonly ParsedHtmlAttribute[];
  readonly endPos: number;
}

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * Finds the exclusive end index of an HTML5 comment starting at `lt` (`<!--`) per
 * WHATWG HTML5 13.2.5.45/46/50: handles abrupt closures `<!-->` and `<!--->`, normal `-->`,
 * and bang-closed `--!>`, whichever closes earliest.
 */
export function findHtmlCommentEnd(html: string, lt: number): number {
  const len = html.length;
  const bodyStart = lt + 4;
  if (bodyStart >= len) return len;
  // 13.2.5.45 Comment start state: `<!-->`
  if (html.charCodeAt(bodyStart) === 62 /* > */) {
    return bodyStart + 1;
  }
  // 13.2.5.46 Comment start dash state: `<!--->`
  if (
    html.charCodeAt(bodyStart) === 45 /* - */ &&
    bodyStart + 1 < len &&
    html.charCodeAt(bodyStart + 1) === 62 /* > */
  ) {
    return bodyStart + 2;
  }
  const endNormal = html.indexOf("-->", bodyStart);
  const endBang = html.indexOf("--!>", bodyStart);
  if (endNormal >= 0 && (endBang < 0 || endNormal < endBang)) {
    return endNormal + 3;
  }
  if (endBang >= 0) {
    return endBang + 4;
  }
  return len;
}

/**
 * WHATWG-aligned quote- and entity-aware HTML tag & attribute parser. Correctly keeps `>` inside
 * single- or double-quoted attribute values inside the tag, handles `/` attribute separators and
 * self-closing flags, treats a leading `=` as the first character of the attribute name per
 * WHATWG HTML5 13.2.5.32, and decodes HTML entities in attribute names and values.
 */
export function parseHtmlTagAt(html: string, start: number): ParsedHtmlTag | null {
  const len = html.length;
  if (start >= len || html.charCodeAt(start) !== 60 /* < */) return null;
  let pos = start + 1;
  let isClosing = false;
  if (pos < len && html.charCodeAt(pos) === 47 /* / */) {
    isClosing = true;
    pos += 1;
  }
  if (pos >= len || !isAsciiLetter(html.charCodeAt(pos))) return null;

  const nameStart = pos;
  while (pos < len) {
    const ch = html.charCodeAt(pos);
    if (ch === 60 /* < */) return null;
    if (isAsciiWhitespace(ch) || ch === 62 /* > */ || ch === 47 /* / */) break;
    pos += 1;
  }
  const tagName = html.slice(nameStart, pos).toLowerCase();
  const attrs: ParsedHtmlAttribute[] = [];
  let selfClosing = false;

  while (pos < len) {
    let sawSlash = false;
    while (pos < len) {
      const ch = html.charCodeAt(pos);
      if (isAsciiWhitespace(ch)) {
        sawSlash = false;
        pos += 1;
        continue;
      }
      if (ch === 47 /* / */) {
        sawSlash = true;
        pos += 1;
        continue;
      }
      break;
    }
    if (pos >= len) break;
    if (html.charCodeAt(pos) === 62 /* > */) {
      selfClosing = sawSlash;
      pos += 1;
      break;
    }
    const attrNameStart = pos;
    // WHATWG HTML5 13.2.5.32: a leading `=` is consumed as the first character of the attribute
    // name rather than acting as an empty-name value delimiter.
    if (html.charCodeAt(pos) === 61 /* = */) {
      pos += 1;
    }
    while (pos < len) {
      const ch = html.charCodeAt(pos);
      if (isAsciiWhitespace(ch) || ch === 61 /* = */ || ch === 62 /* > */ || ch === 47 /* / */) {
        break;
      }
      pos += 1;
    }
    const rawAttrName = html.slice(attrNameStart, pos);
    const attrName = decodeHtmlEntities(rawAttrName).trim().toLowerCase();

    while (pos < len && isAsciiWhitespace(html.charCodeAt(pos))) pos += 1;

    if (pos < len && html.charCodeAt(pos) === 61 /* = */) {
      pos += 1;
      while (pos < len && isAsciiWhitespace(html.charCodeAt(pos))) pos += 1;
      let rawVal = "";
      if (
        pos < len &&
        (html.charCodeAt(pos) === 34 /* " */ || html.charCodeAt(pos) === 39) /* ' */
      ) {
        const quote = html.charCodeAt(pos);
        pos += 1;
        const valStart = pos;
        while (pos < len && html.charCodeAt(pos) !== quote) pos += 1;
        rawVal = html.slice(valStart, pos);
        if (pos < len && html.charCodeAt(pos) === quote) pos += 1;
      } else {
        const valStart = pos;
        while (pos < len) {
          const ch = html.charCodeAt(pos);
          if (isAsciiWhitespace(ch) || ch === 62 /* > */) break;
          pos += 1;
        }
        rawVal = html.slice(valStart, pos);
      }
      if (attrName) {
        attrs.push({ name: attrName, value: decodeHtmlEntities(rawVal), hasValue: true });
      }
    } else if (attrName) {
      attrs.push({ name: attrName, value: "", hasValue: false });
    }
  }

  return { tagName, isClosing, selfClosing, attrs, endPos: pos };
}

function matchesAsciiCaseInsensitiveAt(
  haystack: string,
  offset: number,
  lowerNeedle: string,
): boolean {
  if (offset + lowerNeedle.length > haystack.length) return false;
  for (let i = 0; i < lowerNeedle.length; i += 1) {
    let ch = haystack.charCodeAt(offset + i);
    if (ch >= 65 && ch <= 90) ch += 32;
    if (ch !== lowerNeedle.charCodeAt(i)) return false;
  }
  return true;
}

function findRawTextCloseEnd(html: string, from: number, tagName: string): number {
  const len = html.length;
  const target = `</${tagName}`;
  let search = from;
  while (search < len) {
    const idx = html.indexOf("<", search);
    if (idx < 0) return len;
    if (matchesAsciiCaseInsensitiveAt(html, idx, target)) {
      const after = idx + target.length;
      if (after >= len) return len;
      const ch = html.charCodeAt(after);
      if (isAsciiWhitespace(ch) || ch === 62 /* > */ || ch === 47 /* / */) {
        const parsedClose = parseHtmlTagAt(html, idx);
        if (parsedClose) return parsedClose.endPos;
        const gt = html.indexOf(">", after);
        return gt >= 0 ? gt + 1 : len;
      }
    }
    search = idx + 1;
  }
  return len;
}

const FOREIGN_CONTENT_TAGS: ReadonlySet<string> = new Set(["svg", "math"]);

const RCDATA_OR_RAWTEXT_CONTAINER_TAGS: ReadonlySet<string> = new Set([
  "textarea",
  "title",
  "xmp",
  "noembed",
  "noframes",
]);

const STRIPPED_RAWTEXT_BLOCK_TAGS: ReadonlySet<string> = new Set(["iframe", "noscript"]);

const ALWAYS_STRIPPED_TAGS: ReadonlySet<string> = new Set([
  "base",
  "iframe",
  "object",
  "embed",
  "applet",
  "form",
  "link",
  "noscript",
]);

const SAFE_META_NAMES: ReadonlySet<string> = new Set([
  "viewport",
  "description",
  "color-scheme",
  "theme-color",
]);

function isAllowedMetaTag(tag: ParsedHtmlTag): boolean {
  if (tag.isClosing || tag.attrs.length === 0) return false;
  // Never allow any http-equiv attribute (even alongside safe or data-* attributes).
  for (const attr of tag.attrs) {
    if (attr.name === "http-equiv") return false;
  }
  // Allow `<meta charset="...">` only when charset is the sole attribute.
  if (tag.attrs.length === 1 && tag.attrs[0]?.name === "charset") {
    return true;
  }
  // Otherwise allow only tiny safe metadata names with ONLY `name` and `content` attributes.
  let hasSafeName = false;
  for (const attr of tag.attrs) {
    if (attr.name !== "name" && attr.name !== "content") return false;
    if (attr.name === "name") {
      const normalized = attr.value.trim().toLowerCase();
      if (!SAFE_META_NAMES.has(normalized)) return false;
      hasSafeName = true;
    }
  }
  return hasSafeName;
}

function sanitizeInteractiveSpaceHtmlPass(input: string): string {
  const len = input.length;
  let out = "";
  let cursor = 0;
  let foreignDepth = 0;

  while (cursor < len) {
    const lt = input.indexOf("<", cursor);
    if (lt < 0) {
      out += input.slice(cursor);
      break;
    }
    if (lt > cursor) {
      out += input.slice(cursor, lt);
    }

    // HTML5 comments (13.2.5.45/46/50): `<!-->`, `<!--->`, `-->`, `--!>`
    if (input.startsWith("<!--", lt)) {
      const nextPos = findHtmlCommentEnd(input, lt);
      out += input.slice(lt, nextPos);
      cursor = nextPos;
      continue;
    }

    // Foreign-content CDATA sections (`<![CDATA[ ... ]]>`) inside `<svg>`/`<math>`.
    if (foreignDepth > 0 && input.startsWith("<![CDATA[", lt)) {
      const endCdata = input.indexOf("]]>", lt + 9);
      const nextPos = endCdata >= 0 ? endCdata + 3 : len;
      out += input.slice(lt, nextPos);
      cursor = nextPos;
      continue;
    }

    // Declarations / processing instructions (`<!DOCTYPE ...>`, `<?...?>`, bogus comments `<!...>`)
    const nextCode = lt + 1 < len ? input.charCodeAt(lt + 1) : -1;
    if (nextCode === 33 /* ! */ || nextCode === 63 /* ? */) {
      const gt = input.indexOf(">", lt + 2);
      const nextPos = gt >= 0 ? gt + 1 : len;
      out += input.slice(lt, nextPos);
      cursor = nextPos;
      continue;
    }

    const parsed = parseHtmlTagAt(input, lt);
    if (!parsed) {
      out += "<";
      cursor = lt + 1;
      continue;
    }

    // Track foreign-content nesting (`<svg>`/`<math>`) so `<script>`/`<style>` inside foreign
    // content never enters HTML rawtext skip.
    if (FOREIGN_CONTENT_TAGS.has(parsed.tagName)) {
      if (parsed.isClosing) {
        foreignDepth = Math.max(0, foreignDepth - 1);
      } else if (!parsed.selfClosing) {
        foreignDepth += 1;
      }
      out += input.slice(lt, parsed.endPos);
      cursor = parsed.endPos;
      continue;
    }

    // Preserve HTML rawtext/RCDATA blocks (`<script>`, `<style>`, `<textarea>`, `<title>`, `<xmp>`,
    // `<noembed>`, `<noframes>`) in HTML namespace only — NEVER inside foreign content and NEVER
    // when self-closing (`<script/>`/`<style/>`).
    if (
      foreignDepth === 0 &&
      !parsed.isClosing &&
      !parsed.selfClosing &&
      (parsed.tagName === "script" ||
        parsed.tagName === "style" ||
        RCDATA_OR_RAWTEXT_CONTAINER_TAGS.has(parsed.tagName))
    ) {
      const rawEnd = findRawTextCloseEnd(input, parsed.endPos, parsed.tagName);
      out += input.slice(lt, rawEnd);
      cursor = rawEnd;
      continue;
    }

    // Strip blocked rawtext containers (`<iframe>`, `<noscript>`) along with their rawtext bodies
    // in HTML namespace so `<script>` inside them cannot desync downstream parsing.
    if (
      foreignDepth === 0 &&
      !parsed.isClosing &&
      !parsed.selfClosing &&
      STRIPPED_RAWTEXT_BLOCK_TAGS.has(parsed.tagName)
    ) {
      cursor = findRawTextCloseEnd(input, parsed.endPos, parsed.tagName);
      continue;
    }

    if (ALWAYS_STRIPPED_TAGS.has(parsed.tagName)) {
      cursor = parsed.endPos;
      continue;
    }

    if (parsed.tagName === "meta") {
      if (isAllowedMetaTag(parsed)) {
        out += input.slice(lt, parsed.endPos);
      }
      cursor = parsed.endPos;
      continue;
    }

    out += input.slice(lt, parsed.endPos);
    cursor = parsed.endPos;
  }

  return out;
}

const MAX_HTML_SANITIZE_PASSES = 64;

/**
 * WHATWG-aligned quote- and entity-aware HTML sanitizer that strips blocked tags (`base`,
 * `iframe`, `object`, `embed`, `applet`, `form`, `link`, `noscript`, and non-allowlisted `meta`)
 * to a true fixed point. Fails closed (`""`) if obfuscated nested markup has not converged within
 * the safety iteration cap.
 */
export function sanitizeInteractiveSpaceHtml(rawHtml: string): string {
  if (!rawHtml) return "";
  let current = rawHtml.replaceAll("\u0000", "");
  for (let pass = 0; pass < MAX_HTML_SANITIZE_PASSES; pass += 1) {
    const next = sanitizeInteractiveSpaceHtmlPass(current);
    if (next === current) return next;
    current = next;
  }
  // Fail closed when deeply nested tag-reassembly markup fails to converge.
  return "";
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

  try {
    if (document.currentScript && typeof document.currentScript.remove === "function") {
      document.currentScript.remove();
    }
  } catch (_) {}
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
