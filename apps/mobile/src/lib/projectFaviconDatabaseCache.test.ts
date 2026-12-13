import { pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { PROJECT_FAVICON_MAX_DATA_URL_LENGTH } from "@t3tools/client-runtime/project-favicon-cache";

const native = vi.hoisted(() => ({
  load: vi.fn(async (_url: string, options: { maxWidth: number; maxHeight: number }) => ({
    width: options.maxWidth,
    height: options.maxHeight,
    release: vi.fn(),
  })),
  write: vi.fn(async () => {}),
  path: vi.fn(async () => "/cache/thumbnail"),
  read: vi.fn(),
  writeFile: vi.fn(async () => {}),
  remove: vi.fn(),
}));
vi.mock("expo-image", () => ({
  Image: {
    loadAsync: native.load,
    writeToCacheAsync: native.write,
    getCachePathAsync: native.path,
  },
}));
vi.mock("expo-file-system", () => ({
  File: class {
    readonly uri: string;
    exists = true;
    size = 24_000;
    base64 = native.read;
    write = native.writeFile;
    delete = native.remove;
    constructor(...parts: Array<string>) {
      this.uri = parts.join("/");
    }
  },
  Paths: { cache: "file:///cache" },
}));

import { downscaleProjectFavicon } from "./projectFaviconDatabaseCache";

const png = "iVBORw0KGgoAAAAA";
const image = { url: "https://remote/icon.png" };

beforeEach(() => {
  vi.clearAllMocks();
  native.read.mockReset().mockResolvedValue(png);
  native.load.mockReset().mockImplementation(async (_url, { maxWidth }) => ({
    width: maxWidth,
    height: maxWidth,
    release: vi.fn(),
  }));
});

describe("mobile project icon thumbnails", () => {
  it("reduces an oversized encoding and deletes temporary thumbnail files", async () => {
    native.read.mockResolvedValueOnce(
      `iVBORw0KGgo${"a".repeat(PROJECT_FAVICON_MAX_DATA_URL_LENGTH)}`,
    );
    const thumbnail = await downscaleProjectFavicon(image, new AbortController().signal);
    expect(thumbnail).toBe(`data:image/png;base64,${png}`);
    expect(native.load.mock.calls.map(([, options]) => options.maxWidth)).toEqual([96, 48]);
    expect(native.remove).toHaveBeenCalledTimes(2);
    for (const call of native.load.mock.results)
      expect((await call.value).release).toHaveBeenCalledOnce();
  });

  it("downscales *.pavra.invalid favicons from downloaded bytes without passing *.pavra.invalid to Image.loadAsync", async () => {
    const pavraOrigin = pavraRelayOrigin("wss://relay.example.test", new Uint8Array(32).fill(9));
    const pavraUrl = `${pavraOrigin}/api/assets/tok/icon.png`;
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

    const thumbnail = await downscaleProjectFavicon(
      { url: pavraUrl, mimeType: "image/png", bytes },
      new AbortController().signal,
    );

    expect(thumbnail).toBe(`data:image/png;base64,${png}`);
    expect(native.writeFile).toHaveBeenCalledWith(bytes);
    expect(native.load).toHaveBeenCalledWith(
      expect.stringMatching(/^file:\/\/\/cache\/pavra-favicon-.+\.png$/),
      { maxWidth: 96, maxHeight: 96 },
    );
    expect(native.load.mock.calls[0]?.[0]).not.toContain("pavra.invalid");
    // Deletes both the downscaled thumbnail cache file and the temporary source file.
    expect(native.remove).toHaveBeenCalledTimes(2);
  });
});
