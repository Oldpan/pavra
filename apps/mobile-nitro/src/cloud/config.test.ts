import { describe, expect, it } from "@effect/vitest";

import {
  CLERK_PUBLISHABLE_KEY,
  CLERK_RELAY_JWT_TEMPLATE,
  hasCloudConfig,
  RELAY_URL,
} from "./config.ts";

describe("cloud/config", () => {
  it("disables official cloud defaults in Pavra", () => {
    expect(CLERK_PUBLISHABLE_KEY).toBeNull();
    expect(CLERK_RELAY_JWT_TEMPLATE).toBeNull();
    expect(RELAY_URL).toBeNull();
    expect(hasCloudConfig()).toBe(false);
  });
});
