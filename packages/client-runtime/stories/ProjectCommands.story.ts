import { AuthFilesystemWriteScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, it } from "@effect/vitest";

import type { EnvironmentProject } from "../src/state/models.ts";
import * as Story from "../testkit/story/Story.ts";

const { Commands } = Story;

const ENV_ID = EnvironmentId.make("target");
const SCRATCH_PROJECT_ID = ProjectId.make("scratch");

const SCRATCH_PROJECT: EnvironmentProject = {
  id: SCRATCH_PROJECT_ID,
  environmentId: ENV_ID,
  title: "Scratch",
  workspaceRoot: "/scratch",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-01T12:00:00.000Z",
  updatedAt: "2026-10-01T12:00:00.000Z",
  isScratch: true,
};

describe("Spec: Project Commands and Optimistic File Overlays", () => {
  it.effect("reopens cached files with SWR while revalidating from the host", () => {
    const target = Commands.host(ENV_ID, { label: "Target Host" });
    const foo = { cwd: "/repo", relativePath: "foo" } as const;

    return Story.make({ name: "project-read-file-swr", hosts: [target] })(
      Commands.serveProjectFiles(target, {
        files: { foo: "old" },
        scratchProjectId: SCRATCH_PROJECT_ID,
        scopes: [AuthFilesystemWriteScope],
      }),
      Commands.connect(target),

      Commands.file(target, foo, "open"),
      Commands.expectFile(target, foo, { contents: "old", readCount: 1 }),
      Commands.file(target, foo, "close"),

      Commands.setHostFiles(target, { files: { foo: "saved elsewhere" } }),
      Commands.file(target, foo, { open: { expectWarmContents: "old" } }),
      Commands.expectFile(target, foo, { contents: "saved elsewhere", readCount: 2 }),
      Commands.file(target, foo, "close"),
    );
  });

  it.effect(
    "retains saved overlays on read failure, clears them on confirming refresh, and keeps newer drafts",
    () => {
      const target = Commands.host(ENV_ID, { label: "Target Host" });
      const bar = { cwd: "/repo", relativePath: "bar" } as const;

      return Story.make({ name: "project-optimistic-file-overlay", hosts: [target] })(
        Commands.serveProjectFiles(target, {
          files: { bar: "old" },
          scratchProjectId: SCRATCH_PROJECT_ID,
          scopes: [AuthFilesystemWriteScope],
        }),
        Commands.connect(target),

        Commands.file(target, bar, "open"),
        Commands.expectFile(target, bar, { contents: "old", rememberAs: "bar-original" }),

        Commands.setFileOverlay(target, bar, {
          fromRemembered: "bar-original",
          contents: "saved",
          saved: true,
        }),
        Commands.setHostFiles(target, { failReads: true }),
        Commands.file(target, bar, "refresh"),
        Commands.expectFile(target, bar, { failed: true }),
        Commands.expectOverlay(target, bar, "saved"),

        Commands.setHostFiles(target, { failReads: false }),
        Commands.file(target, bar, "refresh"),
        Commands.expectFile(target, bar, { contents: "old", sameAs: "bar-original" }),
        Commands.expectOverlay(target, bar, null),

        Commands.setFileOverlay(target, bar, {
          fromRemembered: "bar-original",
          contents: "newer draft",
          saved: false,
        }),
        Commands.file(target, bar, "refresh"),
        Commands.expectFile(target, bar, { contents: "old" }),
        Commands.expectOverlay(target, bar, "newer draft"),
      );
    },
  );

  it.effect("suspends openScratch until the created project arrives in the client store", () => {
    const target = Commands.host(ENV_ID, { label: "Target Host" });

    return Story.make({ name: "project-open-scratch-arrival", hosts: [target] })(
      Commands.serveProjectFiles(target, {
        scratchProjectId: SCRATCH_PROJECT_ID,
        scopes: [AuthFilesystemWriteScope],
      }),
      Commands.connect(target),

      Commands.openScratch(target, "start"),
      Commands.openScratch(target, { deliver: SCRATCH_PROJECT }),
    );
  });
});

describe("Pavra command permissions and conversation isolation", () => {
  const host = Commands.host(ENV_ID, { label: "Test coordinator" });
  it.effect("gates schedules, dispatch and both sides of a delivery on the current session", () =>
    Story.make({ name: "pavra-schedule-permissions", hosts: [host] })(
      Commands.connect(host),
      Commands.grant(host, [AuthFilesystemWriteScope]),
      Commands.expectPavraPermissions(host, false),
      Commands.grant(host, AuthStandardClientScopes),
      Commands.expectPavraPermissions(host, true),
      Commands.expectPavraSchedules(host),
      Commands.grant(host, [AuthFilesystemWriteScope]),
      Commands.expectPavraPermissions(host, false),
    ),
  );
  it.effect("keys report pages by the original chat and cursor and refuses stale responses", () =>
    Story.make({ name: "pavra-report-pages", hosts: [host] })(
      Commands.connect(host),
      Commands.grant(host, AuthStandardClientScopes),
      Commands.expectPavraReports(host),
    ),
  );
  it.effect("isolates the two sides of a task and reads a fresh report after a remote update", () =>
    Story.make({ name: "pavra-task-reports", hosts: [host] })(
      Commands.connect(host),
      Commands.grant(host, AuthStandardClientScopes),
      Commands.expectPavraTaskDetails(host),
    ),
  );
});
