import { describe, expect, it } from "vite-plus/test";

import { PAVRA, pavraAndroidRelease } from "./pavraIdentity.ts";

describe("PAVRA identity", () => {
  it("exposes unified Pavra version and build metadata", () => {
    expect(PAVRA.name).toBe("Pavra");
    expect(PAVRA.version).toBe("2.19.0");
    expect(PAVRA.build).toBe(19);
    expect(pavraAndroidRelease(PAVRA.version)).toEqual({
      tag: "pavra-v2.19.0",
      page: "https://github.com/Oldpan/pavra/releases/tag/pavra-v2.19.0",
      url: "https://github.com/Oldpan/pavra/releases/download/pavra-v2.19.0/pavra-arm64.apk",
    });
  });
});
