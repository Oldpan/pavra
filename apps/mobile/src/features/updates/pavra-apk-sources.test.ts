import { describe, expect, it } from "vite-plus/test";

import {
  buildPavraDownloadCandidates,
  buildPavraMetadataEndpoints,
  buildPavraUpdateMirrors,
  normalizeAcceleratorPrefix,
  normalizeMirrorOrigin,
  orderPavraUpdateMirrors,
  PAVRA_GITHUB_MIRROR,
  PAVRA_PUBLIC_MIRRORS,
  pavraReleaseApi,
  rewritePavraReleaseUrl,
} from "./pavra-apk-sources";

const canonicalApkUrl =
  "https://github.com/Oldpan/pavra/releases/download/pavra-v2.15.0/pavra-arm64.apk";
const canonicalManifestUrl = "https://github.com/Oldpan/pavra/releases/latest/download/update.json";

describe("pavra-apk-sources", () => {
  it("normalizes only strict HTTPS mirror origins and accelerator prefixes", () => {
    expect(normalizeMirrorOrigin("https://dl.example.com/")).toBe("https://dl.example.com");
    expect(normalizeMirrorOrigin("http://dl.example.com")).toBeNull();
    expect(normalizeMirrorOrigin("https://dl.example.com/subpath")).toBeNull();
    expect(normalizeMirrorOrigin("https://user:pass@dl.example.com")).toBeNull();
    expect(normalizeMirrorOrigin("https://dl.example.com/?x=1")).toBeNull();

    expect(normalizeAcceleratorPrefix("https://mirror.example.com")).toBe(
      "https://mirror.example.com/",
    );
    expect(normalizeAcceleratorPrefix("https://mirror.example.com/proxy")).toBe(
      "https://mirror.example.com/proxy/",
    );
    expect(normalizeAcceleratorPrefix("http://mirror.example.com/")).toBeNull();
  });

  it("builds default mirrors with public accelerators before direct GitHub", () => {
    const mirrors = buildPavraUpdateMirrors();
    expect(mirrors.map((m) => m.id)).toEqual([
      ...PAVRA_PUBLIC_MIRRORS.map((m) => m.id),
      PAVRA_GITHUB_MIRROR.id,
    ]);
  });

  it("ignores non-string manifest placeholders serialized from null on Android", () => {
    expect(normalizeMirrorOrigin({})).toBeNull();
    expect(normalizeMirrorOrigin(123)).toBeNull();
    expect(normalizeAcceleratorPrefix({})).toBeNull();
    expect(normalizeAcceleratorPrefix(false)).toBeNull();

    const mirrors = buildPavraUpdateMirrors({
      mirrorOrigin: {},
      accelerators: {},
    });
    expect(mirrors.map((m) => m.id)).toEqual([
      ...PAVRA_PUBLIC_MIRRORS.map((m) => m.id),
      PAVRA_GITHUB_MIRROR.id,
    ]);
  });

  it("prepends a configured self-hosted mirror and allows overriding or disabling public accelerators", () => {
    const withSelfHosted = buildPavraUpdateMirrors({
      mirrorOrigin: "https://dl.example.com/",
      accelerators: "",
    });
    expect(withSelfHosted.map((m) => m.id)).toEqual(["self-hosted", "github"]);

    const custom = buildPavraUpdateMirrors({
      accelerators: "https://a.example.com, https://b.example.com/gh/, http://insecure.example.com",
    });
    expect(custom).toEqual([
      { id: "custom-0", label: "a.example.com", prefix: "https://a.example.com/" },
      { id: "custom-1", label: "b.example.com", prefix: "https://b.example.com/gh/" },
      PAVRA_GITHUB_MIRROR,
    ]);
  });

  it("only rewrites canonical Pavra GitHub release URLs", () => {
    const selfHosted = buildPavraUpdateMirrors({
      mirrorOrigin: "https://dl.example.com",
      accelerators: "",
    })[0]!;
    const accelerator = PAVRA_PUBLIC_MIRRORS[0]!;

    expect(rewritePavraReleaseUrl(selfHosted, canonicalManifestUrl)).toBe(
      "https://dl.example.com/update.json",
    );
    expect(rewritePavraReleaseUrl(selfHosted, canonicalApkUrl)).toBe(
      "https://dl.example.com/download/2.15.0/pavra-arm64.apk",
    );
    expect(rewritePavraReleaseUrl(accelerator, canonicalApkUrl)).toBe(
      `${accelerator.prefix}${canonicalApkUrl}`,
    );
    expect(rewritePavraReleaseUrl(PAVRA_GITHUB_MIRROR, canonicalApkUrl)).toBe(canonicalApkUrl);

    expect(
      rewritePavraReleaseUrl(accelerator, "https://github.com/other/repo/releases/download/v1/a"),
    ).toBeNull();
    expect(rewritePavraReleaseUrl(selfHosted, "https://example.org/pavra-arm64.apk")).toBeNull();
  });

  it("prioritizes persisted preferred mirror then winning metadata mirror for downloads", () => {
    const mirrors = buildPavraUpdateMirrors();
    expect(orderPavraUpdateMirrors(mirrors, ["ghfast", "gh-proxy-org"]).map((m) => m.id)).toEqual([
      "ghfast",
      "gh-proxy-org",
      "edgeone-gh-proxy",
      "gh-proxy-com",
      "github",
    ]);

    const candidates = buildPavraDownloadCandidates(
      { url: canonicalApkUrl, githubAssetId: 99, sourceMirrorId: "gh-proxy-org" },
      mirrors,
      "ghfast",
    );
    expect(candidates.map((c) => c.url)).toEqual([
      `https://ghfast.top/${canonicalApkUrl}`,
      `https://gh-proxy.org/${canonicalApkUrl}`,
      `https://edgeone.gh-proxy.org/${canonicalApkUrl}`,
      `https://gh-proxy.com/${canonicalApkUrl}`,
      canonicalApkUrl,
      `${pavraReleaseApi}/assets/99`,
    ]);
    expect(candidates.at(-1)?.headers).toEqual({ Accept: "application/octet-stream" });
  });

  it("includes every mirror manifest and the GitHub API in metadata endpoints", () => {
    const mirrors = buildPavraUpdateMirrors({ mirrorOrigin: "https://dl.example.com" });
    const endpoints = buildPavraMetadataEndpoints(mirrors, "gh-proxy-org");
    expect(endpoints[0]).toEqual({
      kind: "manifest",
      url: `https://gh-proxy.org/${canonicalManifestUrl}`,
      mirrorId: "gh-proxy-org",
      label: "gh-proxy.org",
    });
    expect(endpoints[1]).toEqual({
      kind: "manifest",
      url: "https://dl.example.com/update.json",
      mirrorId: "self-hosted",
      label: "dl.example.com",
      selfHostedOrigin: "https://dl.example.com",
    });
    expect(endpoints.at(-1)).toEqual({
      kind: "github-api",
      url: `${pavraReleaseApi}/latest`,
      mirrorId: "github",
      label: "GitHub",
    });
  });
});
