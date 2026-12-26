import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_PAGE_CHARS,
  PAVRA_PAGE_HISTORY,
  type PavraSpacePageChange,
} from "@t3tools/contracts/pavraJournal";
import { togglePageRow } from "@t3tools/shared/pavra/spacePage";
import type { Page } from "./journalStore.ts";
import { taskKey } from "./taskLedger.ts";

export interface SpaceReply {
  readonly messageId: string;
  readonly text: string;
  readonly updatedAt: string;
  readonly threadId: ThreadId;
}

export function pageProposal(reply: SpaceReply) {
  // An explicit, complete block in a final reply is a proposal, never an instruction.
  const result = /^\x60{3}pavra-page[ \t]*\r?\n([\s\S]+?)\r?\n\x60{3}[ \t]*\r?$/mu.exec(reply.text);
  const content = result?.[1]?.trim();
  if (!content || content.length > PAVRA_PAGE_CHARS || /\x60{3}|\x00/u.test(content)) return null;
  if (!reply.messageId.trim() || reply.messageId.length > 300) return null;
  return { messageId: reply.messageId, content, updatedAt: reply.updatedAt };
}

export function proposePage(page: Page, reply: SpaceReply): Page {
  const lastResponse = taskKey(reply.threadId, reply.messageId);
  if (page.lastResponse === lastResponse) return page;
  const proposal = pageProposal(reply);
  if (!proposal) return page;
  // Consume matching replies too. Otherwise a later checklist edit brings the old
  // proposal back. A watermark-only write must not invalidate an open editor.
  if (page.versions[0]?.content === proposal.content) {
    return {
      ...page,
      lastResponse,
      proposal: null,
      sequence: page.sequence + (page.proposal ? 1 : 0),
    };
  }
  return { ...page, sequence: page.sequence + 1, lastResponse, proposal };
}

export function changePage(
  page: Page,
  change: Exclude<PavraSpacePageChange, { action: "openEditor" }>,
  updatedAt: string,
): Page | null {
  if (change.action === "dismissProposal") {
    return page.proposal ? { ...page, sequence: page.sequence + 1, proposal: null } : page;
  }
  const current = page.versions[0];
  const content =
    change.action === "publish"
      ? change.content.trim()
      : change.action === "toggle"
        ? togglePageRow(current?.content ?? "", change.row)
        : page.versions.find((record) => record.version === change.version)?.content;
  if (!content || content.length > PAVRA_PAGE_CHARS || content.includes("\u0000")) return null;
  if (content === current?.content) return page;
  const next = {
    version: (current?.version ?? 0) + 1,
    content,
    updatedAt,
    restoredFrom: change.action === "restore" ? change.version : null,
  };
  return {
    ...page,
    sequence: page.sequence + 1,
    // Ticking a box or restoring an older version does not decline a pending suggestion.
    proposal:
      change.action === "publish" || content === page.proposal?.content ? null : page.proposal,
    versions: [next, ...page.versions].slice(0, PAVRA_PAGE_HISTORY),
  };
}
