import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );

    it("suppresses T3 coding/orchestration/browser/device instructions for Pavra Personal Assistant threads", () => {
      const context = buildCodexAdditionalContext(runtime, {
        browser: true,
        device: true,
        pavraAgent: true,
      });
      const combined = Object.values(context)
        .map((entry) => entry.value)
        .join("\n");
      NodeAssert.ok(Buffer.byteLength(combined, "utf8") <= 1_000);
      NodeAssert.ok(!combined.includes("orchestrator_capabilities"));
      NodeAssert.ok(!combined.includes("delegate_task"));
      NodeAssert.ok(!combined.includes("preview_status"));
      NodeAssert.ok(!combined.includes("device_open"));
      NodeAssert.ok(!combined.includes("link_pull_request"));
    });
  });
});
