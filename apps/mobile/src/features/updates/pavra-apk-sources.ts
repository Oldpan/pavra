import { PAVRA } from "@t3tools/shared/pavraIdentity";

export const pavraReleaseApi = "https://api.github.com/repos/Oldpan/pavra/releases";

export interface PavraUpdateMirror {
  readonly id: string;
  readonly label: string;
  /** Prefix accelerator for github.com release URLs (e.g. "https://edgeone.gh-proxy.org/"). */
  readonly prefix?: string;
  /** Self-hosted mirror origin serving /update.json and /download/<version>/<file>. */
  readonly selfHostedOrigin?: string;
}

export interface PavraMetadataEndpoint {
  readonly kind: "manifest" | "github-api";
  readonly url: string;
  readonly mirrorId: string;
  readonly label: string;
  readonly selfHostedOrigin?: string;
}

export interface PavraDownloadCandidate {
  readonly url: string;
  readonly mirrorId: string;
  readonly label: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export const PAVRA_GITHUB_MIRROR: PavraUpdateMirror = {
  id: "github",
  label: "GitHub",
};

/**
 * Public GitHub release accelerators tried before direct GitHub on constrained networks.
 * Accelerators are untrusted transport only: every manifest is schema-validated against
 * Pavra's release contract and every downloaded APK is verified against SHA-256 and the
 * installed app's signing certificate before Android can install it.
 */
export const PAVRA_PUBLIC_MIRRORS: ReadonlyArray<PavraUpdateMirror> = [
  {
    id: "edgeone-gh-proxy",
    label: "edgeone.gh-proxy.org",
    prefix: "https://edgeone.gh-proxy.org/",
  },
  {
    id: "gh-proxy-org",
    label: "gh-proxy.org",
    prefix: "https://gh-proxy.org/",
  },
  {
    id: "ghfast",
    label: "ghfast.top",
    prefix: "https://ghfast.top/",
  },
  {
    id: "gh-proxy-com",
    label: "gh-proxy.com",
    prefix: "https://gh-proxy.com/",
  },
];

const PAVRA_TAGGED_ASSET_URL = new RegExp(
  `^${escapeRegex(PAVRA.releases)}/download/pavra-v(\\d+\\.\\d+\\.\\d+)/([0-9A-Za-z][0-9A-Za-z._-]*)$`,
);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeMirrorOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== "/" && parsed.pathname !== "")
  ) {
    return null;
  }
  return parsed.origin;
}

export function normalizeAcceleratorPrefix(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }
  const normalizedPath = parsed.pathname.endsWith("/") ? parsed.pathname : `${parsed.pathname}/`;
  return `${parsed.origin}${normalizedPath}`;
}

export function buildPavraUpdateMirrors(options?: {
  readonly mirrorOrigin?: unknown;
  readonly accelerators?: unknown;
}): ReadonlyArray<PavraUpdateMirror> {
  const mirrors: Array<PavraUpdateMirror> = [];
  const seen = new Set<string>();

  const selfOrigin = normalizeMirrorOrigin(options?.mirrorOrigin);
  if (selfOrigin) {
    mirrors.push({
      id: "self-hosted",
      label: new URL(selfOrigin).host,
      selfHostedOrigin: selfOrigin,
    });
    seen.add(`origin:${selfOrigin}`);
  }

  if (typeof options?.accelerators === "string") {
    let customIndex = 0;
    for (const part of options.accelerators.split(",")) {
      const prefix = normalizeAcceleratorPrefix(part);
      if (!prefix || seen.has(`prefix:${prefix}`)) continue;
      seen.add(`prefix:${prefix}`);
      mirrors.push({
        id: `custom-${customIndex++}`,
        label: new URL(prefix).host,
        prefix,
      });
    }
  } else {
    for (const mirror of PAVRA_PUBLIC_MIRRORS) {
      if (mirror.prefix && !seen.has(`prefix:${mirror.prefix}`)) {
        seen.add(`prefix:${mirror.prefix}`);
        mirrors.push(mirror);
      }
    }
  }

  mirrors.push(PAVRA_GITHUB_MIRROR);
  return mirrors;
}

export function orderPavraUpdateMirrors(
  mirrors: ReadonlyArray<PavraUpdateMirror>,
  preferredIds: ReadonlyArray<string | null | undefined>,
): ReadonlyArray<PavraUpdateMirror> {
  const prioritized: Array<PavraUpdateMirror> = [];
  const used = new Set<string>();
  for (const id of preferredIds) {
    if (!id || used.has(id)) continue;
    const match = mirrors.find((mirror) => mirror.id === id);
    if (match) {
      prioritized.push(match);
      used.add(match.id);
    }
  }
  for (const mirror of mirrors) {
    if (!used.has(mirror.id)) {
      prioritized.push(mirror);
      used.add(mirror.id);
    }
  }
  return prioritized;
}

export function rewritePavraReleaseUrl(
  mirror: PavraUpdateMirror,
  canonicalUrl: string,
): string | null {
  if (!canonicalUrl.startsWith(`${PAVRA.releases}/`)) return null;

  if (mirror.selfHostedOrigin) {
    if (canonicalUrl === `${PAVRA.releases}/latest/download/update.json`) {
      return `${mirror.selfHostedOrigin}/update.json`;
    }
    const tagged = PAVRA_TAGGED_ASSET_URL.exec(canonicalUrl);
    if (!tagged) return null;
    const [, version, fileName] = tagged;
    return `${mirror.selfHostedOrigin}/download/${version}/${fileName}`;
  }

  if (mirror.prefix) {
    return `${mirror.prefix}${canonicalUrl}`;
  }

  return canonicalUrl;
}

export function buildPavraMetadataEndpoints(
  mirrors: ReadonlyArray<PavraUpdateMirror>,
  preferredMirrorId?: string | null,
): ReadonlyArray<PavraMetadataEndpoint> {
  const ordered = orderPavraUpdateMirrors(mirrors, [preferredMirrorId]);
  const manifestUrl = `${PAVRA.releases}/latest/download/update.json`;
  const endpoints: Array<PavraMetadataEndpoint> = [];
  const seen = new Set<string>();

  for (const mirror of ordered) {
    const rewritten = rewritePavraReleaseUrl(mirror, manifestUrl);
    if (!rewritten || seen.has(rewritten)) continue;
    seen.add(rewritten);
    endpoints.push({
      kind: "manifest",
      url: rewritten,
      mirrorId: mirror.id,
      label: mirror.label,
      ...(mirror.selfHostedOrigin ? { selfHostedOrigin: mirror.selfHostedOrigin } : {}),
    });
  }

  endpoints.push({
    kind: "github-api",
    url: `${pavraReleaseApi}/latest`,
    mirrorId: PAVRA_GITHUB_MIRROR.id,
    label: PAVRA_GITHUB_MIRROR.label,
  });

  return endpoints;
}

export function buildPavraDownloadCandidates(
  apk: {
    readonly url: string;
    readonly githubAssetId?: number;
    readonly sourceMirrorId?: string;
  },
  mirrors: ReadonlyArray<PavraUpdateMirror>,
  preferredMirrorId?: string | null,
): ReadonlyArray<PavraDownloadCandidate> {
  const ordered = orderPavraUpdateMirrors(mirrors, [preferredMirrorId, apk.sourceMirrorId]);
  const candidates: Array<PavraDownloadCandidate> = [];
  const seen = new Set<string>();

  for (const mirror of ordered) {
    const rewritten = rewritePavraReleaseUrl(mirror, apk.url);
    if (!rewritten || seen.has(rewritten)) continue;
    seen.add(rewritten);
    candidates.push({
      url: rewritten,
      mirrorId: mirror.id,
      label: mirror.label,
    });
  }

  if (apk.githubAssetId !== undefined) {
    const apiAssetUrl = `${pavraReleaseApi}/assets/${apk.githubAssetId}`;
    if (!seen.has(apiAssetUrl)) {
      seen.add(apiAssetUrl);
      candidates.push({
        url: apiAssetUrl,
        mirrorId: PAVRA_GITHUB_MIRROR.id,
        label: PAVRA_GITHUB_MIRROR.label,
        headers: { Accept: "application/octet-stream" },
      });
    }
  }

  return candidates;
}
