import {
  PAVRA_SPACE_APP_MAX_BYTES,
  type PavraSpaceHostContext,
} from "@t3tools/contracts/pavraSpace";
import * as parse5 from "parse5";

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
 * Decodes numeric (`&#114;`, `&#00000000115;`, `&#x72;`, `&#X00000072;`, with optional trailing
 * semicolon) and common named HTML character references so entity-obfuscated secrets, forgotten
 * phrases, or attribute values cannot evade inspection.
 */
export function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input
    .replace(
      /&(?:#[xX]([0-9a-fA-F]+)|#([0-9]+)|([a-zA-Z][a-zA-Z0-9]{1,31}));?/gu,
      (full, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
        if (hex !== undefined || dec !== undefined) {
          const digits = (hex ?? dec!).replace(/^0+/u, "");
          if (digits.length === 0) return "\ufffd";
          const maxDigits = hex !== undefined ? 6 : 7;
          if (digits.length > maxDigits) return "\ufffd";
          const codePoint = Number.parseInt(digits, hex !== undefined ? 16 : 10);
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

type Parse5Document = parse5.DefaultTreeAdapterTypes.Document;
type Parse5ParentNode = parse5.DefaultTreeAdapterTypes.ParentNode;
type Parse5ChildNode = parse5.DefaultTreeAdapterTypes.ChildNode;
type Parse5Element = parse5.DefaultTreeAdapterTypes.Element;
type Parse5Template = parse5.DefaultTreeAdapterTypes.Template;

const ALWAYS_STRIPPED_TAGS: ReadonlySet<string> = new Set([
  "base",
  "iframe",
  "object",
  "embed",
  "applet",
  "form",
  "link",
  "noscript",
  "frame",
  "frameset",
]);

const SAFE_META_NAMES: ReadonlySet<string> = new Set([
  "viewport",
  "description",
  "color-scheme",
  "theme-color",
]);

const CODE_CONTAINER_TAGS: ReadonlySet<string> = new Set(["script", "style"]);

const RAWTEXT_INSPECTABLE_TAGS: ReadonlySet<string> = new Set([
  "noscript",
  "iframe",
  "xmp",
  "noembed",
  "noframes",
  "plaintext",
]);

const HTML_BLOCK_BREAK_TAGS: ReadonlySet<string> = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "caption",
  "dd",
  "details",
  "dialog",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "header",
  "hgroup",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "title",
  "tr",
  "ul",
]);

const MAX_PARSE5_SANITIZE_PASSES = 4;
const MAX_PARSE5_AST_DEPTH = 256;

function isTemplateElement(node: Parse5Element): node is Parse5Template {
  return (
    node.namespaceURI === parse5.html.NS.HTML &&
    node.tagName === "template" &&
    "content" in node &&
    node.content !== null &&
    typeof node.content === "object"
  );
}

function isExactHostCspMeta(node: Parse5Element): boolean {
  if (node.namespaceURI !== parse5.html.NS.HTML || node.tagName.toLowerCase() !== "meta") {
    return false;
  }
  if (node.attrs.length !== 2) return false;
  let hasHttpEquiv = false;
  let hasContent = false;
  for (const attr of node.attrs) {
    if (attr.namespace) return false;
    const name = attr.name.toLowerCase();
    if (name === "http-equiv" && attr.value === "Content-Security-Policy") {
      hasHttpEquiv = true;
    } else if (name === "content" && attr.value === PAVRA_SPACE_STRICT_CSP) {
      hasContent = true;
    } else {
      return false;
    }
  }
  return hasHttpEquiv && hasContent;
}

function isAllowedUserMetaElement(node: Parse5Element): boolean {
  if (node.namespaceURI !== parse5.html.NS.HTML) return false;
  if (node.attrs.length === 0) return false;
  // Never allow any http-equiv attribute or namespaced attribute on user `<meta>`.
  for (const attr of node.attrs) {
    if (attr.namespace) return false;
    if (attr.name.toLowerCase() === "http-equiv") return false;
  }
  // Allow `<meta charset="...">` only when charset is the sole attribute.
  if (node.attrs.length === 1 && node.attrs[0]!.name.toLowerCase() === "charset") {
    return true;
  }
  // Otherwise allow only tiny safe metadata names with ONLY `name` and `content` attributes.
  let hasSafeName = false;
  for (const attr of node.attrs) {
    const name = attr.name.toLowerCase();
    if (name !== "name" && name !== "content") return false;
    if (name === "name") {
      if (!SAFE_META_NAMES.has(attr.value.trim().toLowerCase())) return false;
      hasSafeName = true;
    }
  }
  return hasSafeName;
}

function hasMalformedTagName(node: Parse5Element): boolean {
  return node.tagName.includes("<");
}

function isBlockedElement(
  node: Parse5Element,
  options?: { readonly allowExactHostCspMeta?: boolean },
): boolean {
  const tagName = node.tagName.toLowerCase();
  if (ALWAYS_STRIPPED_TAGS.has(tagName)) return true;
  if (tagName === "meta") {
    if (options?.allowExactHostCspMeta === true && isExactHostCspMeta(node)) {
      return false;
    }
    return !isAllowedUserMetaElement(node);
  }
  return false;
}

const UNESCAPED_RAWTEXT_TAGS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "xmp",
  "noembed",
  "noframes",
  "plaintext",
]);

function exceedsMaxParse5AstDepth(root: Parse5ParentNode, maxDepth: number): boolean {
  const stack: Array<{
    readonly node: Parse5ParentNode | Parse5ChildNode;
    readonly depth: number;
  }> = [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > maxDepth) return true;
    const node = current.node;
    if (parse5.defaultTreeAdapter.isElementNode(node) && isTemplateElement(node)) {
      const contentDepth = current.depth + 1;
      if (contentDepth > maxDepth) return true;
      stack.push({ node: node.content, depth: contentDepth });
    }
    if ("childNodes" in node && Array.isArray(node.childNodes)) {
      const nextDepth = current.depth + 1;
      for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
        const child = node.childNodes[i]!;
        if (nextDepth > maxDepth) return true;
        if (parse5.defaultTreeAdapter.isElementNode(child)) {
          stack.push({ node: child, depth: nextDepth });
        }
      }
    }
  }
  return false;
}

function isSafeSerializedRawtextElement(node: Parse5Element): boolean {
  if (node.namespaceURI !== parse5.html.NS.HTML) return true;
  if (!UNESCAPED_RAWTEXT_TAGS.has(node.tagName.toLowerCase())) return true;
  if (exceedsMaxParse5AstDepth(node, MAX_PARSE5_AST_DEPTH)) return false;
  const outer = parse5.serializeOuter(node, { scriptingEnabled: true });
  const probe = parse5.parseFragment(`${outer}<span data-pavra-sentinel=""></span>`, {
    scriptingEnabled: true,
  });
  if (exceedsMaxParse5AstDepth(probe, MAX_PARSE5_AST_DEPTH)) return false;
  const tail = probe.childNodes[probe.childNodes.length - 1];
  return (
    probe.childNodes.length === 2 &&
    tail !== undefined &&
    parse5.defaultTreeAdapter.isElementNode(tail) &&
    tail.tagName === "span" &&
    tail.attrs.some((attr) => attr.name === "data-pavra-sentinel")
  );
}

function pruneAstContainer(root: Parse5ParentNode): number {
  let pruned = 0;
  const stack: Array<{ readonly parent: Parse5ParentNode; readonly phase: "enter" | "exit" }> = [
    { parent: root, phase: "enter" },
  ];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const { parent } = frame;

    if (frame.phase === "enter") {
      // Pre-order pass: drop comments, blocked elements, and unsafe rawtext elements first,
      // then schedule an "exit" pass to unwrap any malformed tag-in-tag wrappers after their
      // descendants have been pruned bottom-up.
      const surviving: Parse5ChildNode[] = [];
      let needsUnwrap = false;
      for (const child of parent.childNodes) {
        if (parse5.defaultTreeAdapter.isCommentNode(child)) {
          pruned += 1;
          continue;
        }
        if (parse5.defaultTreeAdapter.isElementNode(child)) {
          if (isBlockedElement(child) || !isSafeSerializedRawtextElement(child)) {
            pruned += 1;
            continue;
          }
          if (hasMalformedTagName(child)) {
            needsUnwrap = true;
          }
        }
        surviving.push(child);
      }
      parent.childNodes = surviving;

      if (needsUnwrap) {
        stack.push({ parent, phase: "exit" });
      }
      for (let i = surviving.length - 1; i >= 0; i -= 1) {
        const child = surviving[i]!;
        if (parse5.defaultTreeAdapter.isElementNode(child)) {
          if (isTemplateElement(child)) {
            stack.push({ parent: child.content, phase: "enter" });
          }
          stack.push({ parent: child, phase: "enter" });
        }
      }
    } else {
      // Unwrap malformed tag-in-tag elements (e.g. `<m<html>`, `<m<!doctype>`, `<div<script>`,
      // `<me<base>`): drop the malformed element wrapper & attributes while keeping any pruned
      // descendants intact so an unclosed malformed tag never swallows legitimate body content.
      const kept: Parse5ChildNode[] = [];
      for (const child of parent.childNodes) {
        if (parse5.defaultTreeAdapter.isElementNode(child) && hasMalformedTagName(child)) {
          pruned += 1;
          for (const grand of child.childNodes) {
            grand.parentNode = parent;
            kept.push(grand);
          }
          continue;
        }
        kept.push(child);
      }
      parent.childNodes = kept;
    }
  }

  return pruned;
}

function hasBlockedOrCommentNode(
  root: Parse5ParentNode,
  options?: { readonly allowExactHostCspMeta?: boolean },
): boolean {
  const stack: Parse5ParentNode[] = [root];
  while (stack.length > 0) {
    const parent = stack.pop()!;
    for (let i = parent.childNodes.length - 1; i >= 0; i -= 1) {
      const child = parent.childNodes[i]!;
      if (parse5.defaultTreeAdapter.isCommentNode(child)) return true;
      if (parse5.defaultTreeAdapter.isElementNode(child)) {
        if (
          isBlockedElement(child, options) ||
          hasMalformedTagName(child) ||
          !isSafeSerializedRawtextElement(child)
        ) {
          return true;
        }
        if (isTemplateElement(child)) {
          stack.push(child.content);
        }
        stack.push(child);
      }
    }
  }
  return false;
}

function countHttpEquivMetaNodes(root: Parse5ParentNode): number {
  let count = 0;
  const stack: Parse5ParentNode[] = [root];
  while (stack.length > 0) {
    const parent = stack.pop()!;
    for (let i = parent.childNodes.length - 1; i >= 0; i -= 1) {
      const child = parent.childNodes[i]!;
      if (parse5.defaultTreeAdapter.isElementNode(child)) {
        if (
          child.tagName.toLowerCase() === "meta" &&
          child.attrs.some((attr) => attr.name.toLowerCase() === "http-equiv")
        ) {
          count += 1;
        }
        if (isTemplateElement(child)) {
          stack.push(child.content);
        }
        stack.push(child);
      }
    }
  }
  return count;
}

function findDocumentSections(doc: Parse5Document): {
  readonly htmlNode: Parse5Element | null;
  readonly headNode: Parse5Element | null;
  readonly bodyNode: Parse5Element | null;
} {
  let htmlNode: Parse5Element | null = null;
  for (const child of doc.childNodes) {
    if (
      parse5.defaultTreeAdapter.isElementNode(child) &&
      child.namespaceURI === parse5.html.NS.HTML &&
      child.tagName === "html"
    ) {
      htmlNode = child;
      break;
    }
  }
  if (!htmlNode) return { htmlNode: null, headNode: null, bodyNode: null };
  let headNode: Parse5Element | null = null;
  let bodyNode: Parse5Element | null = null;
  for (const child of htmlNode.childNodes) {
    if (!parse5.defaultTreeAdapter.isElementNode(child)) continue;
    if (child.namespaceURI !== parse5.html.NS.HTML) continue;
    if (!headNode && child.tagName === "head") headNode = child;
    else if (!bodyNode && child.tagName === "body") bodyNode = child;
  }
  return { htmlNode, headNode, bodyNode };
}

function hasMeaningfulChildren(parent: Parse5ParentNode | null): boolean {
  if (!parent) return false;
  for (const child of parent.childNodes) {
    if (parse5.defaultTreeAdapter.isTextNode(child)) {
      if (child.value.trim().length > 0) return true;
      continue;
    }
    if (parse5.defaultTreeAdapter.isElementNode(child)) {
      return true;
    }
  }
  return false;
}

function isExplicitFullDocument(doc: Parse5Document): boolean {
  if (doc.childNodes.some((child) => parse5.defaultTreeAdapter.isDocumentTypeNode(child))) {
    return true;
  }
  const { htmlNode, headNode, bodyNode } = findDocumentSections(doc);
  return Boolean(
    htmlNode?.sourceCodeLocation?.startTag ||
    headNode?.sourceCodeLocation?.startTag ||
    bodyNode?.sourceCodeLocation?.startTag,
  );
}

function verifyAssembledSandboxedDocument(
  doc: Parse5Document,
  expectedBridgeScript: string,
): boolean {
  const { htmlNode, headNode, bodyNode } = findDocumentSections(doc);
  if (!htmlNode || !headNode || !bodyNode) return false;
  // Strict CSP meta MUST be the very first child of `<head>`, followed by host charset,
  // viewport, base style, and exact bootstrap script.
  const firstChild = headNode.childNodes[0];
  if (
    !firstChild ||
    !parse5.defaultTreeAdapter.isElementNode(firstChild) ||
    !isExactHostCspMeta(firstChild)
  ) {
    return false;
  }
  const styleChild = headNode.childNodes[3];
  const scriptChild = headNode.childNodes[4];
  if (
    !styleChild ||
    !parse5.defaultTreeAdapter.isElementNode(styleChild) ||
    styleChild.tagName !== "style" ||
    !styleChild.attrs.some((attr) => attr.name === "id" && attr.value === "pavra-space-base-style")
  ) {
    return false;
  }
  if (
    !scriptChild ||
    !parse5.defaultTreeAdapter.isElementNode(scriptChild) ||
    scriptChild.tagName !== "script" ||
    collectRawTextContent(scriptChild) !== expectedBridgeScript
  ) {
    return false;
  }
  if (hasBlockedOrCommentNode(doc, { allowExactHostCspMeta: true })) return false;
  if (countHttpEquivMetaNodes(doc) !== 1) return false;
  return true;
}

/**
 * WHATWG HTML5 (`parse5`) AST sanitizer that strips blocked elements, swallowing rawtext blocks,
 * and comments across all namespaces and `<template>.content`, enforces a max AST depth guard
 * before serialization, and requires strict re-parse fixed-point idempotence.
 */
export function sanitizeInteractiveSpaceHtml(rawHtml: string): string {
  if (!rawHtml) return "";
  let current = rawHtml.replaceAll("\u0000", "");
  if (!current.trim()) return "";

  const initialProbe = parse5.parse(current, {
    sourceCodeLocationInfo: true,
    scriptingEnabled: true,
  });
  if (exceedsMaxParse5AstDepth(initialProbe, MAX_PARSE5_AST_DEPTH)) {
    return "";
  }
  const isFullDoc = isExplicitFullDocument(initialProbe);

  for (let pass = 0; pass < MAX_PARSE5_SANITIZE_PASSES; pass += 1) {
    const ast: Parse5ParentNode = isFullDoc
      ? parse5.parse(current, { scriptingEnabled: true })
      : parse5.parseFragment(current, { scriptingEnabled: true });
    if (exceedsMaxParse5AstDepth(ast, MAX_PARSE5_AST_DEPTH)) {
      return "";
    }

    pruneAstContainer(ast);

    if (isFullDoc) {
      const { headNode, bodyNode } = findDocumentSections(ast as Parse5Document);
      if (!hasMeaningfulChildren(headNode) && !hasMeaningfulChildren(bodyNode)) {
        return "";
      }
    }

    const serialized = parse5.serialize(ast, { scriptingEnabled: true });
    if (!serialized.trim()) return "";

    const reparsedSame: Parse5ParentNode = isFullDoc
      ? parse5.parse(serialized, { scriptingEnabled: true })
      : parse5.parseFragment(serialized, { scriptingEnabled: true });
    if (exceedsMaxParse5AstDepth(reparsedSame, MAX_PARSE5_AST_DEPTH)) {
      return "";
    }

    const reparsedDocTrue = parse5.parse(serialized, { scriptingEnabled: true });
    if (exceedsMaxParse5AstDepth(reparsedDocTrue, MAX_PARSE5_AST_DEPTH)) {
      return "";
    }

    const reparsedDocFalse = parse5.parse(serialized, { scriptingEnabled: false });
    if (exceedsMaxParse5AstDepth(reparsedDocFalse, MAX_PARSE5_AST_DEPTH)) {
      return "";
    }

    const reserializedTrue = parse5.serialize(reparsedDocTrue, { scriptingEnabled: true });
    const reparsedRoundTrip = parse5.parse(reserializedTrue, { scriptingEnabled: true });
    if (exceedsMaxParse5AstDepth(reparsedRoundTrip, MAX_PARSE5_AST_DEPTH)) {
      return "";
    }
    const reserializedRoundTrip = parse5.serialize(reparsedRoundTrip, {
      scriptingEnabled: true,
    });

    const reserializedFalse = parse5.serialize(reparsedDocFalse, { scriptingEnabled: false });
    const reparsedFalseRoundTrip = parse5.parse(reserializedFalse, { scriptingEnabled: false });
    if (exceedsMaxParse5AstDepth(reparsedFalseRoundTrip, MAX_PARSE5_AST_DEPTH)) {
      return "";
    }
    const reserializedFalseRoundTrip = parse5.serialize(reparsedFalseRoundTrip, {
      scriptingEnabled: false,
    });

    let sameCleanAndFixed = true;
    let canonicalResult = reserializedTrue;
    if (!isFullDoc) {
      const reserializedSame = parse5.serialize(reparsedSame, { scriptingEnabled: true });
      const reparsedSameRoundTrip = parse5.parseFragment(reserializedSame, {
        scriptingEnabled: true,
      });
      if (exceedsMaxParse5AstDepth(reparsedSameRoundTrip, MAX_PARSE5_AST_DEPTH)) {
        return "";
      }
      const reserializedSameRoundTrip = parse5.serialize(reparsedSameRoundTrip, {
        scriptingEnabled: true,
      });
      sameCleanAndFixed =
        !hasBlockedOrCommentNode(reparsedSameRoundTrip) &&
        reserializedSame === reserializedSameRoundTrip;
      canonicalResult = reserializedSame;
    }

    const clean =
      !hasBlockedOrCommentNode(reparsedSame) &&
      !hasBlockedOrCommentNode(reparsedDocTrue) &&
      !hasBlockedOrCommentNode(reparsedDocFalse) &&
      !hasBlockedOrCommentNode(reparsedRoundTrip) &&
      !hasBlockedOrCommentNode(reparsedFalseRoundTrip) &&
      sameCleanAndFixed &&
      reserializedTrue === reserializedRoundTrip &&
      reserializedFalse === reserializedFalseRoundTrip;

    if (clean) {
      return canonicalResult.trim() ? canonicalResult : "";
    }

    current = serialized;
  }

  // Fail closed if markup failed to stabilize cleanly and idempotently without blocked elements.
  return "";
}

export interface ParsedHtmlInspectableSegments {
  readonly visibleTexts: readonly string[];
  readonly codeBlocks: readonly string[];
  readonly attributeValues: readonly string[];
  readonly comments: readonly string[];
}

function collectDirectTextContent(parent: Parse5ParentNode): string {
  let out = "";
  for (const node of parent.childNodes ?? []) {
    if (parse5.defaultTreeAdapter.isTextNode(node)) {
      out += node.value;
    }
  }
  return out;
}

function collectRawTextContent(root: Parse5ParentNode): string {
  const parts: string[] = [];
  const stack: Array<Parse5ParentNode | Parse5ChildNode> = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (parse5.defaultTreeAdapter.isTextNode(current)) {
      parts.push(current.value);
      continue;
    }
    if ("childNodes" in current && Array.isArray(current.childNodes)) {
      for (let i = current.childNodes.length - 1; i >= 0; i -= 1) {
        const child = current.childNodes[i]!;
        if (
          parse5.defaultTreeAdapter.isTextNode(child) ||
          parse5.defaultTreeAdapter.isElementNode(child)
        ) {
          stack.push(child);
        }
      }
    }
  }
  return parts.join("");
}

/**
 * Iteratively walks a WHATWG HTML5 (`parse5`) AST (including `<template>.content`, foreign-namespace
 * subtrees, `<noscript>`, and `srcdoc` payloads across all namespaces) to collect decoded visible
 * text, `<script>`/`<style>` rawtext, decoded attribute values, and `#comment` data for secret
 * and Forget exclusion inspection without recursion.
 */
export function extractParsedHtmlInspectableSegments(html: string): ParsedHtmlInspectableSegments {
  if (!html) {
    return { visibleTexts: [], codeBlocks: [], attributeValues: [], comments: [] };
  }

  const visibleTexts = new Set<string>();
  const codeBlocks = new Set<string>();
  const attributeValues = new Set<string>();
  const comments = new Set<string>();

  const addVisible = (value: string) => {
    const normalized = value.replace(/\s+/gu, " ").trim();
    if (normalized) visibleTexts.add(normalized);
  };

  type ScopeItem = {
    readonly root: Parse5ParentNode;
    readonly nestedDepth: number;
  };
  type WalkItem =
    | { readonly kind: "node"; readonly node: Parse5ChildNode }
    | { readonly kind: "close"; readonly isBlock: boolean; readonly isForeignCode: boolean };

  const scopeStack: ScopeItem[] = [
    { root: parse5.parse(html, { scriptingEnabled: true }), nestedDepth: 0 },
  ];

  while (scopeStack.length > 0) {
    const { root, nestedDepth } = scopeStack.pop()!;
    const blockSpaced: string[] = [];
    const tagSpaced: string[] = [];
    const walkStack: WalkItem[] = [];
    let foreignCodeDepth = 0;

    for (let i = root.childNodes.length - 1; i >= 0; i -= 1) {
      walkStack.push({ kind: "node", node: root.childNodes[i]! });
    }

    while (walkStack.length > 0) {
      const item = walkStack.pop()!;
      if (item.kind === "close") {
        if (item.isBlock) blockSpaced.push(" ");
        tagSpaced.push(" ");
        if (item.isForeignCode) foreignCodeDepth -= 1;
        continue;
      }

      const child = item.node;
      if (parse5.defaultTreeAdapter.isCommentNode(child)) {
        const data = child.data.trim();
        if (data) comments.add(data);
        continue;
      }
      if (parse5.defaultTreeAdapter.isTextNode(child)) {
        blockSpaced.push(child.value);
        tagSpaced.push(child.value);
        continue;
      }
      if (!parse5.defaultTreeAdapter.isElementNode(child)) continue;

      const tag = child.tagName.toLowerCase();
      const isHtmlNamespace = child.namespaceURI === parse5.html.NS.HTML;
      const hasOnlyTextChildren = child.childNodes.every((n) =>
        parse5.defaultTreeAdapter.isTextNode(n),
      );

      for (const attr of child.attrs) {
        const trimmed = attr.value.trim();
        if (!trimmed) continue;
        attributeValues.add(trimmed);
        if (
          nestedDepth < 2 &&
          tag === "iframe" &&
          attr.name.toLowerCase() === "srcdoc" &&
          trimmed.includes("<")
        ) {
          scopeStack.push({
            root: parse5.parseFragment(trimmed, { scriptingEnabled: true }),
            nestedDepth: nestedDepth + 1,
          });
        }
      }

      if (CODE_CONTAINER_TAGS.has(tag)) {
        if (isHtmlNamespace && hasOnlyTextChildren) {
          const rawCode = collectRawTextContent(child).trim();
          if (rawCode) codeBlocks.add(rawCode);
          continue;
        }
        // Always capture direct text nodes at every nesting level (O(N) total) to match browser
        // SVG/MathML `ChildTextContent()` semantics, capture the full raw text superset once at
        // the outermost foreign code container, and continue walking the full subtree.
        const directCode = collectDirectTextContent(child).trim();
        if (directCode) codeBlocks.add(directCode);
        if (foreignCodeDepth === 0) {
          const rawCode = collectRawTextContent(child).trim();
          if (rawCode) codeBlocks.add(rawCode);
        }
      }

      if (isTemplateElement(child)) {
        scopeStack.push({ root: child.content, nestedDepth });
        continue;
      }

      if (isHtmlNamespace && RAWTEXT_INSPECTABLE_TAGS.has(tag) && hasOnlyTextChildren) {
        const rawText = collectRawTextContent(child);
        if (rawText.trim()) {
          addVisible(rawText);
          const decodedRaw = decodeHtmlEntities(rawText);
          if (decodedRaw !== rawText) addVisible(decodedRaw);
          if (nestedDepth < 2 && (tag === "noscript" || tag === "iframe")) {
            scopeStack.push({
              root: parse5.parseFragment(rawText, { scriptingEnabled: false }),
              nestedDepth: nestedDepth + 1,
            });
          }
        }
        continue;
      }

      const isBlock = HTML_BLOCK_BREAK_TAGS.has(tag);
      const isForeignCode = CODE_CONTAINER_TAGS.has(tag);
      if (isBlock) blockSpaced.push(" ");
      tagSpaced.push(" ");
      if (isForeignCode) foreignCodeDepth += 1;

      walkStack.push({ kind: "close", isBlock, isForeignCode });
      for (let i = child.childNodes.length - 1; i >= 0; i -= 1) {
        walkStack.push({ kind: "node", node: child.childNodes[i]! });
      }
    }

    addVisible(blockSpaced.join(""));
    addVisible(tagSpaced.join(""));
  }

  return {
    visibleTexts: Array.from(visibleTexts),
    codeBlocks: Array.from(codeBlocks),
    attributeValues: Array.from(attributeValues),
    comments: Array.from(comments),
  };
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

/**
 * Wraps Interactive Live Space HTML in a strict-CSP document with a frozen `window.pavraSpace`
 * bridge, extracting `<head>`/`<body>` via `parse5` and failing closed on re-parse anomalies.
 */
export function buildSandboxedSpaceDocument(input: BuildSandboxedSpaceDocumentInput): string {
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
  const assembleDocument = (userHeadHtml: string, userBodyHtml: string): string =>
    `<!doctype html>
<html>
<head><meta http-equiv="Content-Security-Policy" content="${PAVRA_SPACE_STRICT_CSP}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1"><style id="pavra-space-base-style">${baseStyle}</style><script>${bridgeScript}</script>${userHeadHtml}</head>
<body>${userBodyHtml}</body>
</html>`;

  let currentHtml = input.html ? input.html.replaceAll("\u0000", "") : "";
  if (!currentHtml.trim()) {
    return assembleDocument("", "");
  }

  for (let pass = 0; pass < MAX_PARSE5_SANITIZE_PASSES; pass += 1) {
    const userDoc = parse5.parse(currentHtml, { scriptingEnabled: true });
    if (exceedsMaxParse5AstDepth(userDoc, MAX_PARSE5_AST_DEPTH)) {
      return assembleDocument("", "");
    }
    pruneAstContainer(userDoc);
    const { headNode, bodyNode } = findDocumentSections(userDoc);
    const userHeadHtml = headNode ? parse5.serialize(headNode, { scriptingEnabled: true }) : "";
    const userBodyHtml = bodyNode ? parse5.serialize(bodyNode, { scriptingEnabled: true }) : "";

    const candidateDoc = assembleDocument(userHeadHtml, userBodyHtml);
    const reparsedTrue = parse5.parse(candidateDoc, { scriptingEnabled: true });
    if (exceedsMaxParse5AstDepth(reparsedTrue, MAX_PARSE5_AST_DEPTH)) {
      return assembleDocument("", "");
    }
    const reparsedFalse = parse5.parse(candidateDoc, { scriptingEnabled: false });
    if (exceedsMaxParse5AstDepth(reparsedFalse, MAX_PARSE5_AST_DEPTH)) {
      return assembleDocument("", "");
    }

    const reserializedTrue = parse5.serialize(reparsedTrue, { scriptingEnabled: true });
    const reparsedRoundTrip = parse5.parse(reserializedTrue, { scriptingEnabled: true });
    if (exceedsMaxParse5AstDepth(reparsedRoundTrip, MAX_PARSE5_AST_DEPTH)) {
      return assembleDocument("", "");
    }
    const reserializedRoundTrip = parse5.serialize(reparsedRoundTrip, {
      scriptingEnabled: true,
    });

    const reserializedFalse = parse5.serialize(reparsedFalse, { scriptingEnabled: false });
    const reparsedFalseRoundTrip = parse5.parse(reserializedFalse, { scriptingEnabled: false });
    if (exceedsMaxParse5AstDepth(reparsedFalseRoundTrip, MAX_PARSE5_AST_DEPTH)) {
      return assembleDocument("", "");
    }
    const reserializedFalseRoundTrip = parse5.serialize(reparsedFalseRoundTrip, {
      scriptingEnabled: false,
    });

    if (
      verifyAssembledSandboxedDocument(reparsedTrue, bridgeScript) &&
      verifyAssembledSandboxedDocument(reparsedFalse, bridgeScript) &&
      verifyAssembledSandboxedDocument(reparsedRoundTrip, bridgeScript) &&
      verifyAssembledSandboxedDocument(reparsedFalseRoundTrip, bridgeScript) &&
      reserializedTrue === reserializedRoundTrip &&
      reserializedFalse === reserializedFalseRoundTrip
    ) {
      return candidateDoc;
    }

    currentHtml = parse5.serialize(userDoc, { scriptingEnabled: true });
  }

  // Fail closed to a safe empty body while preserving strict CSP and frozen host bridge.
  return assembleDocument("", "");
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
