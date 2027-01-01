import {
  resolveActiveSpacePage,
  resolveOpenEditorThreadId,
} from "@t3tools/client-runtime/pavra/journal";
import { pageRows } from "@t3tools/shared/pavra/spacePage";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PAVRA_PAGE_CHARS, type PavraSpacePage } from "@t3tools/contracts/pavraJournal";
import { describe, expect, it } from "vite-plus/test";

import {
  canConfirmSpacePageRestore,
  canExportSpaceHtml,
  evaluateSpacePageDraft,
  normalizePageContent,
  shouldShowSpaceDrawerPreview,
  toggleSpacePageChecklist,
} from "./AssistantSpacePage.logic";

const SPACE_A = "11111111-1111-4111-8111-111111111111";
const SPACE_B = "22222222-2222-4222-8222-222222222222";
const EDITOR_THREAD = ThreadId.make("pavra-assistant-side-33333333-3333-4333-8333-333333333333");
const REV_1 = "a".repeat(64);
const REV_2 = "b".repeat(64);
const REV_3 = "c".repeat(64);

function makePage(overrides: Partial<PavraSpacePage> = {}): PavraSpacePage {
  return {
    spaceId: SPACE_A,
    revision: REV_1,
    editorThreadId: EDITOR_THREAD,
    editorArchived: false,
    proposal: null,
    versions: [
      {
        version: 2,
        content:
          "# Trip plan\n- [ ] Book train\n- [x] Pack charger\nhttps://example.com <script>x</script>",
        updatedAt: "2026-12-14T10:00:00.000Z",
        restoredFrom: null,
      },
      {
        version: 1,
        content: "# Trip plan\n- [ ] Book train",
        updatedAt: "2026-12-14T09:00:00.000Z",
        restoredFrom: null,
      },
    ],
    ...overrides,
  };
}

describe("AssistantSpacePage.logic", () => {
  it("isolates pages by spaceId and yields to newer stream updates over pending returns", () => {
    const streamV1 = makePage({ revision: REV_1 });
    const returnedV2 = makePage({ revision: REV_2 });
    const streamV3 = makePage({ revision: REV_3 });
    const wrongSpace = makePage({ spaceId: SPACE_B, revision: REV_1 });

    expect(resolveActiveSpacePage(wrongSpace, null, SPACE_A)).toBeNull();
    expect(
      resolveActiveSpacePage(streamV1, { fromRevision: REV_1, page: returnedV2 }, SPACE_A)
        ?.revision,
    ).toBe(REV_2);
    expect(
      resolveActiveSpacePage(streamV3, { fromRevision: REV_1, page: returnedV2 }, SPACE_A)
        ?.revision,
    ).toBe(REV_3);
    expect(
      resolveActiveSpacePage(streamV1, { fromRevision: REV_1, page: wrongSpace }, SPACE_A)
        ?.revision,
    ).toBe(REV_1);
  });

  it("blocks saving concurrent modifications while preserving draft content and bounds", () => {
    const page = makePage({ revision: REV_1 });
    expect(normalizePageContent("   ")).toBeNull();
    expect(normalizePageContent("ok\u0000bad")).toBeNull();
    expect(normalizePageContent("a".repeat(PAVRA_PAGE_CHARS + 1))).toBeNull();

    const draft = {
      baseRevision: REV_1,
      content: "# Trip plan\n- [x] Book train",
      previewing: true,
    };
    expect(evaluateSpacePageDraft(draft, page).canSave).toBe(true);
    expect(evaluateSpacePageDraft(draft, makePage({ revision: REV_2 }))).toMatchObject({
      conflict: true,
      canSave: false,
    });
  });

  it("toggles checklist rows cleanly and parses markup/links only as plain text rows", () => {
    const page = makePage();
    const rows = pageRows(page.versions[0]!.content);
    expect(rows.map((row) => [row.index, row.type, row.checked, row.text])).toEqual([
      [0, "heading", false, "Trip plan"],
      [1, "check", false, "Book train"],
      [2, "check", true, "Pack charger"],
      [3, "text", false, "https://example.com <script>x</script>"],
    ]);

    const toggled = toggleSpacePageChecklist(page, 1);
    expect(toggled).toEqual({
      revision: REV_1,
      content:
        "# Trip plan\n- [x] Book train\n- [x] Pack charger\nhttps://example.com <script>x</script>",
    });
    expect(toggleSpacePageChecklist(page, 0)).toBeNull();
  });

  it("validates spaceId on openEditor responses and gates version restore on revision", () => {
    expect(resolveOpenEditorThreadId(makePage(), SPACE_A)).toBe(EDITOR_THREAD);
    expect(resolveOpenEditorThreadId(makePage({ editorArchived: true }), SPACE_A)).toBeNull();
    expect(
      resolveOpenEditorThreadId(
        makePage({ editorThreadId: ThreadId.make("another-project") }),
        SPACE_A,
      ),
    ).toBeNull();
    expect(resolveOpenEditorThreadId(makePage({ spaceId: SPACE_B }), SPACE_A)).toBeNull();

    const page = makePage({ revision: REV_1 });
    expect(canConfirmSpacePageRestore({ version: 1, baseRevision: REV_1 }, page)).toEqual({
      conflict: false,
      allowed: true,
    });
    expect(canConfirmSpacePageRestore({ version: 2, baseRevision: REV_1 }, page)).toEqual({
      conflict: false,
      allowed: false,
    });
    expect(
      canConfirmSpacePageRestore(
        { version: 1, baseRevision: REV_1 },
        makePage({ revision: REV_2 }),
      ),
    ).toEqual({
      conflict: true,
      allowed: false,
    });
  });

  it("allows exportHtml and drawer preview action on interactive-only Spaces and pending proposals", () => {
    // Interactive-only Space (no Markdown version yet) MUST allow exportHtml!
    expect(
      canExportSpaceHtml({
        canExportHtml: true,
        hasMarkdownVersion: false,
        hasInteractiveApp: true,
        exportingHtml: false,
      }),
    ).toBe(true);
    // Markdown-only Space still allows exportHtml
    expect(
      canExportSpaceHtml({
        canExportHtml: true,
        hasMarkdownVersion: true,
        hasInteractiveApp: false,
        exportingHtml: false,
      }),
    ).toBe(true);
    // Blocks when empty, unsupported, or already exporting
    expect(
      canExportSpaceHtml({
        canExportHtml: true,
        hasMarkdownVersion: false,
        hasInteractiveApp: false,
        exportingHtml: false,
      }),
    ).toBe(false);
    expect(
      canExportSpaceHtml({
        canExportHtml: false,
        hasMarkdownVersion: false,
        hasInteractiveApp: true,
        exportingHtml: false,
      }),
    ).toBe(false);
    expect(
      canExportSpaceHtml({
        canExportHtml: true,
        hasMarkdownVersion: false,
        hasInteractiveApp: true,
        exportingHtml: true,
      }),
    ).toBe(false);

    // SpacePageDrawerCard primary label uses preview whenever markdown, interactive app,
    // markdown proposal, or interactive app proposal exists; edit only when completely blank.
    expect(
      shouldShowSpaceDrawerPreview({
        hasMarkdownVersion: false,
        hasInteractiveApp: true,
        hasMarkdownProposal: false,
        hasAppProposal: false,
      }),
    ).toBe(true);
    expect(
      shouldShowSpaceDrawerPreview({
        hasMarkdownVersion: false,
        hasInteractiveApp: false,
        hasMarkdownProposal: true,
        hasAppProposal: false,
      }),
    ).toBe(true);
    expect(
      shouldShowSpaceDrawerPreview({
        hasMarkdownVersion: false,
        hasInteractiveApp: false,
        hasMarkdownProposal: false,
        hasAppProposal: true,
      }),
    ).toBe(true);
    expect(
      shouldShowSpaceDrawerPreview({
        hasMarkdownVersion: false,
        hasInteractiveApp: false,
        hasMarkdownProposal: false,
        hasAppProposal: false,
      }),
    ).toBe(false);
  });
});
