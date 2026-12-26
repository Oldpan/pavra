import * as NodeAssert from "node:assert/strict";

import { CodexSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { describe, it } from "vite-plus/test";

import {
  codexAppServerArgs,
  codexExecLaunchArgs,
  resolveCodexLaunchArgs,
} from "./codexLaunchArgs.ts";
import { buildFamilyGatewayCodexLaunchArgs } from "../pavra/PavraFamilyGatewayBridge.ts";

const decodeCodexSettings = Schema.decodeUnknownSync(CodexSettings);

describe("codexAppServerArgs", () => {
  it.each([
    {
      name: "preserves escaped TOML quotes in config values",
      launchArgs: String.raw`--config model=\"gpt-6.1-sol\" --strict-config`,
      version: "0.167.0",
      expected: ["--config", 'model="gpt-6.1-sol"', "--strict-config"],
    },
    {
      name: "lets launch args override the unload delay",
      launchArgs: "-c thread_unload_delay_secs=1800",
      expected: ["-c", "thread_unload_delay_secs=1800"],
    },
    {
      name: "preserves an escaped trailing space in saved launch arguments",
      launchArgs: "--cloud-skills-snapshot /tmp/skills.json\\ ",
      expected: ["--cloud-skills-snapshot", "/tmp/skills.json "],
    },
    {
      name: "drops unescaped Unicode padding around saved launch arguments",
      launchArgs: "\u00a0--strict-config\u00a0",
      version: "0.167.0",
      expected: ["--strict-config"],
    },
    {
      name: "preserves an escaped trailing space in the environment override",
      launchArgs: "--strict-config",
      environment: { T3CODE_CODEX_LAUNCH_ARGS: "--cloud-skills-snapshot skills.json\\ " },
      expected: ["--cloud-skills-snapshot", "skills.json "],
    },
    {
      name: "uses configured arguments when the environment override is blank",
      launchArgs: "--strict-config",
      environment: { T3CODE_CODEX_LAUNCH_ARGS: " \t " },
      version: "0.167.0",
      expected: ["--strict-config"],
    },
  ])("asks Codex to unload unsubscribed threads immediately and $name", (row) => {
    const settings = decodeCodexSettings({ launchArgs: row.launchArgs });
    const launchArgs = resolveCodexLaunchArgs(settings.launchArgs, row.environment ?? {});
    NodeAssert.deepStrictEqual(codexAppServerArgs(launchArgs, row.version), [
      "app-server",
      "-c",
      "thread_unload_delay_secs=0",
      ...row.expected,
    ]);
  });
});

describe("codexExecLaunchArgs", () => {
  it("keeps shared codex flags and omits app-server-only flags", () => {
    NodeAssert.deepStrictEqual(
      codexExecLaunchArgs('--strict-config --enable foo --listen off --config model="gpt 5"'),
      ["--strict-config", "--enable", "foo", "--config", "model=gpt 5"],
    );
  });

  it("preserves all pavra_family gateway -c flags intact for both app-server and exec", () => {
    const channelId = "11111111-1111-4111-8111-111111111111";
    const launchArgs = buildFamilyGatewayCodexLaunchArgs(43210, channelId);
    const expectedFlags = [
      "-c",
      'model_provider="pavra_family"',
      "-c",
      'model_providers.pavra_family.name="Pavra Family"',
      "-c",
      `model_providers.pavra_family.base_url="http://127.0.0.1:43210/c/${channelId}/v1"`,
      "-c",
      'model_providers.pavra_family.wire_api="responses"',
      "-c",
      'model_providers.pavra_family.env_key="PAVRA_FAMILY_GATEWAY_TOKEN"',
      "-c",
      "model_providers.pavra_family.requires_openai_auth=false",
      "-c",
      "model_providers.pavra_family.supports_websockets=false",
    ];
    NodeAssert.deepStrictEqual(codexAppServerArgs(launchArgs), [
      "app-server",
      "-c",
      "thread_unload_delay_secs=0",
      ...expectedFlags,
    ]);
    NodeAssert.deepStrictEqual(codexExecLaunchArgs(launchArgs), expectedFlags);
  });
});
