import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraJournal, PavraJournalChange } from "@t3tools/contracts/pavraJournal";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../test/render";
import "~/index.css";
import { AssistantJournalMemory } from "./AssistantJournalMemory";
import { useState } from "react";
import { togglePageRow } from "@t3tools/shared/pavra/spacePage";
import { SpacePagePreview } from "./AssistantSpacePage";

it("keeps choices local to one group and updates checklist progress without publishing a preview", async () => {
  await page.viewport(360, 800);
  function Preview() {
    const [content, setContent] = useState(
      "# 出发方式\n- (x) 火车\n- ( ) 飞机\n\n- (x) 周六\n- ( ) 周日\n- [ ] 买车票\n- [x] 找酒店",
    );
    return (
      <SpacePagePreview
        content={content}
        onToggleCheck={(index) => setContent(togglePageRow(content, index))}
      />
    );
  }
  await using _screen = await render(<Preview />);
  const option = (name: string) => page.getByRole("radio", { name });
  await expect.element(option("火车")).toBeChecked();
  await option("飞机").click();
  await expect.element(option("飞机")).toBeChecked();
  await expect.element(option("火车")).not.toBeChecked();
  await expect.element(option("周六")).toBeChecked();
  await expect.element(page.getByText("1 / 2")).toBeVisible();
  await page.getByRole("checkbox", { name: "买车票" }).click();
  await expect.element(page.getByText("2 / 2")).toBeVisible();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(360);
});

const threadId = ThreadId.make("pavra-assistant-side-00000000-0000-4000-8000-000000000001");
const noteId = "a".repeat(64);
const revision = "b".repeat(64);
const journal: PavraJournal = {
  threadId,
  revision,
  preferences: {
    autoNotes: true,
    autoBriefs: true,
    importantReminders: false,
    quietFrom: 1320,
    quietUntil: 480,
  },
  notes: [
    {
      id: noteId,
      summary: "Private travel plans",
      updatedAt: "2026-12-12T12:00:00.000Z",
      source: { kind: "message", threadId, messageId: "private-source" },
    },
  ],
  feed: [],
  ideas: [],
  shared: [],
  topics: [],
  reminders: [],
};
const button = (name: string | RegExp) =>
  page.getByRole("button", { name, exact: typeof name === "string" });
const setup = () => {
  const changes: { revision: string; change: PavraJournalChange }[] = [];
  const memory = (view: PavraJournal) => (
    <AssistantJournalMemory
      session={{ openSource: () => {} }}
      journal={view}
      busy={false}
      timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
      onUpdate={async (revision, change) => {
        changes.push({ revision, change });
        return true;
      }}
    />
  );
  return { changes, memory };
};

it("shares only the reviewed summary and keeps the private text and source out of the change", async () => {
  await page.viewport(360, 800);
  const { changes, memory } = setup();
  await using _screen = await render(memory(journal));
  await button(/Private notes/).click();
  await button("Review before sharing").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("I prefer trains");
  expect(changes).toEqual([]);
  await button("Share summary").click();
  expect(changes).toEqual([
    { revision, change: { action: "share", noteId, summary: "I prefer trains" } },
  ]);
});

it("requires confirmation before forgetting and blocks a stale confirmation after a remote edit", async () => {
  const { changes, memory } = setup();
  await using screen = await render(memory(journal));
  await button(/Private notes/).click();
  await button("Forget note").click();
  const confirm = page.getByRole("dialog").getByRole("button", { name: "Forget note" });
  await expect.element(confirm).toBeEnabled();
  expect(changes).toEqual([]);
  await screen.rerender(memory({ ...journal, revision: "c".repeat(64) }));
  await expect.element(confirm).toBeDisabled();
  await button("Cancel").click();
  expect(changes).toEqual([]);
});
