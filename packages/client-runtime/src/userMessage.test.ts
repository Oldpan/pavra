import { describe, expect, it } from "vite-plus/test";

import { GuestMessageId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";

import { resolveUserMessageFileCards, resolveUserMessagePresentation } from "./userMessage.ts";

describe("resolveUserMessageFileCards", () => {
  const file = {
    type: "file" as const,
    id: "report",
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 1024,
  };
  const record = {
    ...file,
    version: 1 as const,
    kind: "file" as const,
    contextId: ComposerContextId.make("report"),
    label: file.name,
    attachmentId: file.id,
  };
  const context = { version: 1 as const, records: [record] };
  const reference = "[report.pdf](t3-context://v1/file/report)";

  it("shows file cards for bare attachments and bound file references", () => {
    for (const text of ["", " \n", reference]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toEqual([file]);
    }
    expect(
      resolveUserMessageFileCards({
        text: `${reference}\n${reference}`,
        attachments: [file],
        context,
      }),
    ).toEqual([file]);
  });

  it("keeps words and unavailable or non-file references in the bubble", () => {
    for (const text of [
      `read ${reference}`,
      "[missing.pdf](t3-context://v1/file/missing)",
      "[report.pdf](t3-context://v1/mention/report)",
    ]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toBeNull();
    }
    expect(resolveUserMessageFileCards({ text: reference, attachments: [file] })).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [file],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              kind: "file",
              contextId: record.contextId,
              label: file.name,
              payload: {},
            },
          ],
        },
      }),
    ).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [{ ...file, id: "other" }],
        context,
      }),
    ).toBeNull();
  });
});

describe("resolveUserMessagePresentation", () => {
  it("folds server deliveries with their sender and text, without exposing control prompts", () => {
    const id = "1".repeat(64);
    const update = {
      role: "user",
      createdBy: "agent",
      creationSource: "server",
      id: "pavra-message-result-" + id,
      text:
        "Pavra supervisor update. Internal instructions.\n" +
        JSON.stringify({
          taskId: id,
          machineName: "Laptop",
          status: "completed",
          result: "All done.",
        }),
    } as const;
    expect(resolveUserMessagePresentation(update)).toMatchObject({
      attribution: "agent",
      agentLabel: "Laptop",
      text: "All done.",
    });
    const report = (status: string, result?: string) =>
      resolveUserMessagePresentation({
        ...update,
        text: "Pavra supervisor update.\n" + JSON.stringify({ taskId: id, status, result }),
      }).text;
    expect(report("cancelled")).toBe("Cancelled");
    expect(report("cancelled", "")).toBe("Cancelled");
    expect(report("completed", "cancelled")).toBe("cancelled");
    expect(report("unknown-status")).toBe("unknown-status");
    expect(
      resolveUserMessagePresentation({
        ...update,
        id: "pavra-message-notice-" + id,
        text: "Pavra task " + id + ".\n" + JSON.stringify("Run checks."),
      }),
    ).toMatchObject({ attribution: "agent", text: "Run checks." });
    expect(
      resolveUserMessagePresentation({
        ...update,
        id: "pavra-message-worker-result-" + id,
        text:
          "Worker outcome for Pavra task " +
          id +
          ".\n" +
          JSON.stringify({ state: "completed", summary: "Passed." }),
      }),
    ).toMatchObject({ attribution: "agent", text: "Passed." });
    for (const other of [
      { ...update, createdBy: "user" as const },
      { ...update, id: "regular" },
      { ...update, text: "Unknown format" },
      { ...update, text: update.text.replace(id, "2".repeat(64)) },
    ])
      expect(resolveUserMessagePresentation(other).text).toBe(other.text);
  });
  it("shows a guest's own words and name, not the attributed text the agent reads", () => {
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: "Message from guest Sam, sent by the owner:\n\nWhy?",
        context: {
          guest: {
            guestMessageId: GuestMessageId.make("guest-message:one"),
            name: "Sam",
            text: "Why?",
          },
        },
      }),
    ).toEqual({ text: "Why?", attribution: "guest", scheduledTaskId: undefined, guestName: "Sam" });
  });
});
