import { resolveActiveSpacePage } from "@t3tools/client-runtime/pavra/journal";
import { PAVRA_PAGE_CHARS, type PavraSpacePage } from "@t3tools/contracts/pavraJournal";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  canSaveSpacePageDraft,
  hasSpacePageConflict,
  SpacePagePreview,
  toggleDraftChecklist,
} from "./AssistantSpacePage";

const SPACE_A = "11111111-1111-4111-8111-111111111111";
const SPACE_B = "22222222-2222-4222-8222-222222222222";
const REV_1 = "1".repeat(64);
const REV_2 = "2".repeat(64);
const REV_3 = "3".repeat(64);
const ISO = "2026-12-15T01:00:00.000Z";

function makePage(spaceId: string, revision: string, version = 1): PavraSpacePage {
  return {
    spaceId,
    revision,
    editorThreadId: null,
    editorArchived: false,
    proposal: null,
    versions: [
      {
        version,
        content: `# Plan v${version}\n- [ ] Step one`,
        updatedAt: ISO,
        restoredFrom: null,
      },
    ],
  };
}

describe("space page concurrency and reconciliation helpers", () => {
  it("shows the returned page immediately until the subscription emits a newer revision", () => {
    const subV1 = makePage(SPACE_A, REV_1, 1);
    const returnedV2 = makePage(SPACE_A, REV_2, 2);
    const subV3 = makePage(SPACE_A, REV_3, 3);

    expect(resolveActiveSpacePage(subV1, { fromRevision: REV_1, page: returnedV2 }, SPACE_A)).toBe(
      returnedV2,
    );

    // Once subscription advances (e.g. concurrent edit on another device), live state wins.
    expect(resolveActiveSpacePage(subV3, { fromRevision: REV_1, page: returnedV2 }, SPACE_A)).toBe(
      subV3,
    );

    const previous = { fromRevision: REV_1, page: returnedV2 };
    expect(resolveActiveSpacePage(null, previous, SPACE_A)).toBeNull();
    expect(resolveActiveSpacePage(makePage(SPACE_B, REV_1), previous, SPACE_A)).toBeNull();
    expect(
      resolveActiveSpacePage(
        subV1,
        { fromRevision: REV_1, page: makePage(SPACE_B, REV_2) },
        SPACE_A,
      ),
    ).toBe(subV1);

    // Never bleed another space's page into the active space.
    expect(resolveActiveSpacePage(makePage(SPACE_B, REV_1, 1), null, SPACE_A)).toBeNull();
  });

  it("detects revision conflicts and enforces page length boundaries", () => {
    expect(hasSpacePageConflict(REV_1, REV_1)).toBe(false);
    expect(hasSpacePageConflict(REV_1, REV_2)).toBe(true);

    expect(canSaveSpacePageDraft("   \n\t ")).toBe(false);
    expect(canSaveSpacePageDraft("bad\u0000text")).toBe(false);
    expect(canSaveSpacePageDraft("# 行程安排")).toBe(true);
    expect(canSaveSpacePageDraft("x".repeat(PAVRA_PAGE_CHARS))).toBe(true);
    expect(canSaveSpacePageDraft("x".repeat(PAVRA_PAGE_CHARS + 1))).toBe(false);
  });

  it("toggles checklist lines without disturbing headings or Chinese text", () => {
    const source = "# 清单\n- [ ] 订机票\n- [x] 办签证\n普通说明";
    const checked = toggleDraftChecklist(source, 1);
    expect(checked).toBe("# 清单\n- [x] 订机票\n- [x] 办签证\n普通说明");
    expect(toggleDraftChecklist(checked, 2)).toBe("# 清单\n- [x] 订机票\n- [ ] 办签证\n普通说明");
  });
});

describe("SpacePagePreview plain-text rendering", () => {
  it("renders headings, checkboxes, bullets, and hostile markup strictly as plain text", () => {
    const content = [
      "# <script>alert(1)</script> 行程",
      "- [ ] 检查 [钓鱼链接](https://evil.example)",
      "- [x] https://evil.example/track",
      "- <img src=x onerror=alert(1)>",
      "普通段落 <a href='https://evil.example'>link</a>",
    ].join("\n");

    const interactiveHtml = renderToStaticMarkup(
      <SpacePagePreview content={content} onToggleCheck={vi.fn()} />,
    );
    expect(interactiveHtml).toContain("<h4");
    expect(interactiveHtml).toContain('role="checkbox"');
    expect(interactiveHtml).toContain('aria-checked="false"');
    expect(interactiveHtml).toContain('aria-checked="true"');
    expect(interactiveHtml).not.toContain("<script");
    expect(interactiveHtml).not.toContain("<img");
    expect(interactiveHtml).not.toContain("<a ");
    expect(interactiveHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

    const readOnlyHtml = renderToStaticMarkup(<SpacePagePreview content={content} />);
    expect(readOnlyHtml).not.toContain("<button");
    expect(readOnlyHtml).not.toContain('role="checkbox"');
    expect(readOnlyHtml).not.toContain("<script");
    expect(readOnlyHtml).not.toContain("<a ");
  });
});
