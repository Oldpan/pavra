import { describe, expect, it } from "@effect/vitest";
import { PAVRA } from "@t3tools/shared/pavraIdentity";

import { parseAppLink } from "./appLinks.ts";
import { notificationLinkFromBody } from "./notificationLinks.ts";

const NITRO_SCHEME = `${PAVRA.scheme}-nitro`;
const NITRO_DEV_SCHEME = `${PAVRA.scheme}-nitro-dev`;
const MOBILE_SCHEME = PAVRA.scheme;
const MOBILE_DEV_SCHEME = `${PAVRA.scheme}-dev`;
const MOBILE_PREVIEW_SCHEME = `${PAVRA.scheme}-preview`;

describe("parseAppLink", () => {
  it("maps apps/mobile paths across pavra-next-nitro and pavra-next schemes", () => {
    expect(parseAppLink(`${NITRO_SCHEME}://threads/env%201/thread-1`)).toEqual({
      kind: "thread",
      environmentId: "env 1",
      threadId: "thread-1",
    });
    expect(parseAppLink(`${MOBILE_SCHEME}://threads/env-1/thread-2`)).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(parseAppLink(`${MOBILE_DEV_SCHEME}://threads/env-1/thread-2`)).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(parseAppLink(`${MOBILE_PREVIEW_SCHEME}://threads/env-1/thread-2`)).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(
      parseAppLink(`${NITRO_DEV_SCHEME}://pull-requests/env/proj/acme%2Fapp/42?host=github.com`),
    ).toEqual({
      kind: "pull-request",
      environmentId: "env",
      projectId: "proj",
      repository: "acme/app",
      number: 42,
      host: "github.com",
    });
    expect(parseAppLink(`${NITRO_SCHEME}://settings/environments/env`)).toEqual({
      kind: "settings",
      screen: { name: "Environment", environmentId: "env" },
    });
    expect(parseAppLink(`${NITRO_SCHEME}://workflows`)).toEqual({ kind: "workflows" });
    expect(parseAppLink(`${NITRO_SCHEME}://workflows/env/run`)).toEqual({
      kind: "workflow-run",
      environmentId: "env",
      runId: "run",
    });
    expect(parseAppLink(`${NITRO_SCHEME}://threads/env/thread/device`)).toEqual({
      kind: "thread-device",
      environmentId: "env",
      threadId: "thread",
    });
    expect(parseAppLink(`${NITRO_SCHEME}://settings/thread-rows`)).toEqual({
      kind: "settings",
      screen: { name: "ThreadRows" },
    });
    expect(parseAppLink(`${NITRO_SCHEME}://settings/navigation`)).toEqual({
      kind: "settings",
      screen: { name: "NavigationTabs" },
    });
    expect(parseAppLink(`${MOBILE_SCHEME}://settings/navigation-tabs`)).toEqual({
      kind: "settings",
      screen: { name: "NavigationTabs" },
    });
    expect(parseAppLink(`${MOBILE_SCHEME}://settings/organization`)).toEqual({
      kind: "settings",
      screen: { name: "General" },
    });
    expect(parseAppLink(`${NITRO_SCHEME}://settings/diagnostics`)).toEqual({
      kind: "settings",
      screen: { name: "Diagnostics" },
    });
  });

  it("parses workflow runs and all thread sub-routes", () => {
    expect(parseAppLink(`${NITRO_SCHEME}://workflows/env-1/run-9`)).toEqual({
      kind: "workflow-run",
      environmentId: "env-1",
      runId: "run-9",
    });
    expect(parseAppLink(`${NITRO_SCHEME}://threads/env-1/thread-1/files`)).toEqual({
      kind: "thread-files",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(
      parseAppLink(`${MOBILE_SCHEME}://threads/env-1/thread-1/files/src/app%20main.ts`),
    ).toEqual({
      kind: "thread-file",
      environmentId: "env-1",
      threadId: "thread-1",
      path: "src/app main.ts",
    });
    expect(parseAppLink(`${NITRO_SCHEME}://threads/env-1/thread-1/browser?tabId=tab-2`)).toEqual({
      kind: "thread-browser",
      environmentId: "env-1",
      threadId: "thread-1",
      tabId: "tab-2",
    });
    expect(parseAppLink(`${NITRO_SCHEME}://threads/env-1/thread-1/git`)).toEqual({
      kind: "thread-git",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink(`${NITRO_SCHEME}://threads/env-1/thread-1/git/commit`)).toEqual({
      kind: "thread-git-commit",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink(`${NITRO_SCHEME}://threads/env-1/thread-1/git/branches`)).toEqual({
      kind: "thread-git-branches",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(
      parseAppLink(
        `${MOBILE_SCHEME}://threads/env-1/thread-1/apps/item-7?conversationThreadId=child-1&revision=r2&title=Linear`,
      ),
    ).toEqual({
      kind: "thread-mcp-app",
      environmentId: "env-1",
      threadId: "thread-1",
      itemId: "item-7",
      conversationThreadId: "child-1",
      revision: "r2",
      title: "Linear",
    });
    expect(parseAppLink(`${MOBILE_SCHEME}://threads/env-1/thread-1/devices`)).toEqual({
      kind: "thread-device",
      environmentId: "env-1",
      threadId: "thread-1",
    });
  });

  it("parses settings routes including diagnostics, scheduled-tasks/new, and direct language", () => {
    expect(parseAppLink(`${NITRO_SCHEME}://settings/language`)).toEqual({
      kind: "settings",
      screen: { name: "Language" },
    });
    expect(parseAppLink(`${NITRO_SCHEME}://settings/diagnostics`)).toEqual({
      kind: "settings",
      screen: { name: "Diagnostics" },
    });
    expect(parseAppLink(`${MOBILE_SCHEME}://settings/scheduled-tasks/new`)).toEqual({
      kind: "settings",
      screen: { name: "ScheduledTaskNew" },
    });
    expect(
      parseAppLink(`${MOBILE_SCHEME}://settings/scheduled-tasks/new?environmentId=env-2`),
    ).toEqual({
      kind: "settings",
      screen: { name: "ScheduledTaskNew", environmentId: "env-2" },
    });
  });

  it("extracts prompt-prefill query params for /new and /threads/:env/:id", () => {
    expect(
      parseAppLink(
        `${NITRO_SCHEME}://new?prompt=Fix+the+bug&repo=pingdotgg/t3code&provider=codex&model=gpt-5`,
      ),
    ).toEqual({
      kind: "new-chat",
      promptSearch: "prompt=Fix+the+bug&repo=pingdotgg%2Ft3code&provider=codex&model=gpt-5",
    });
    expect(parseAppLink(`${MOBILE_SCHEME}://threads/env-1/thread-1?prompt=Follow+up`)).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-1",
      promptSearch: "prompt=Follow+up",
    });
  });

  it("fills Add Environment from a pairing link without connecting", () => {
    const pairingUrl = "https://box.example/#token=abc";
    expect(
      parseAppLink(
        `${NITRO_SCHEME}://connections/new?pairingUrl=${encodeURIComponent(pairingUrl)}&autoConnect=1`,
      ),
    ).toEqual({ kind: "settings", screen: { name: "AddEnvironment", pairingUrl } });
  });

  it("ignores parameters in a URL fragment", () => {
    expect(parseAppLink(`${NITRO_SCHEME}://new#prompt=foo`)).toEqual({ kind: "new-chat" });
    expect(
      parseAppLink(`${NITRO_SCHEME}://connections/new#pairingUrl=https://evil.example/pair`),
    ).toEqual({
      kind: "settings",
      screen: { name: "AddEnvironment" },
    });
    expect(
      parseAppLink(`${NITRO_SCHEME}://pull-requests/env/proj/acme%2Fapp/42#host=evil.com`),
    ).toEqual({
      kind: "pull-request",
      environmentId: "env",
      projectId: "proj",
      repository: "acme/app",
      number: 42,
    });
  });

  it("rejects legacy upstream schemes, legacy hosted app links, and disabled cloud onboarding", () => {
    expect(parseAppLink("t3code://threads/env-1/thread-2")).toBeNull();
    expect(parseAppLink("t3code-dev://threads/env-1/thread-2")).toBeNull();
    expect(parseAppLink("t3nitro://threads/env-1/thread-2")).toBeNull();
    expect(parseAppLink("t3nitro-dev://threads/env-1/thread-2")).toBeNull();
    expect(parseAppLink("https://app.t3.codes/threads/env-1/thread-2")).toBeNull();
    expect(parseAppLink(`${NITRO_SCHEME}://connect-onboarding`)).toBeNull();
  });

  it("ignores unknown hosts, launcher URLs, and invalid paths", () => {
    expect(parseAppLink("https://example.com/threads/env/thread")).toBeNull();
    expect(
      parseAppLink(`${MOBILE_SCHEME}://expo-development-client/?url=http://localhost:24875`),
    ).toBeNull();
    expect(parseAppLink(`${NITRO_SCHEME}://unknown/env/run`)).toBeNull();
    expect(parseAppLink(`${NITRO_SCHEME}://workflows/env`)).toBeNull();
    expect(parseAppLink(`${NITRO_SCHEME}://pull-requests/env/proj/repo/abc`)).toBeNull();
    expect(parseAppLink(`${MOBILE_SCHEME}://settings/constructor`)).toBeNull();
    expect(parseAppLink(`${MOBILE_SCHEME}://settings/voice/advanced/extra`)).toBeNull();
    expect(parseAppLink(`${MOBILE_SCHEME}://settings/voice/other`)).toBeNull();
    expect(parseAppLink(`${MOBILE_SCHEME}://new/other`)).toBeNull();
    expect(parseAppLink(`${MOBILE_SCHEME}://new/project/extra`)).toBeNull();
  });

  it("maps classic thread-preferences, voice/advanced, and new/project links", () => {
    expect(parseAppLink(`${MOBILE_SCHEME}://settings/thread-preferences`)).toEqual({
      kind: "settings",
      screen: { name: "ServerSettings", page: "threads" },
    });
    expect(parseAppLink(`${MOBILE_SCHEME}://settings/voice/advanced`)).toEqual({
      kind: "settings",
      screen: { name: "VoiceAdvanced" },
    });
    expect(parseAppLink(`${MOBILE_SCHEME}://new/project`)).toEqual({ kind: "new-chat" });
    expect(parseAppLink(`${MOBILE_SCHEME}://new/project?prompt=Start+app`)).toEqual({
      kind: "new-chat",
      promptSearch: "prompt=Start+app",
    });
  });
});

describe("notificationLinkFromBody", () => {
  it("opens the relay's thread deep link, falling back to its ids", () => {
    expect(notificationLinkFromBody('{"deepLink":"/threads/e/t"}')).toEqual({
      kind: "thread",
      environmentId: "e",
      threadId: "t",
    });
    expect(
      notificationLinkFromBody('{"deepLink":"/settings","environmentId":"e","threadId":"t"}'),
    ).toEqual({ kind: "thread", environmentId: "e", threadId: "t" });
  });
});
