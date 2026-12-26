import type { PavraFamilyErrorCode } from "@t3tools/contracts/pavraFamily";
import type {
  PavraFamilyInvocation,
  PavraFamilyInvocationStatus,
  PavraFamilyRoomKind,
} from "@t3tools/contracts/pavraFamilyChat";
import { mSource, msg, type M, type Msg } from "gt-i18n";

export type PavraFamilyChatConnectionStatus =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "offline"
  | "unsupported"
  | "revoked";

export type PavraFamilyOutboxStatus = "queued" | "sending" | "retrying" | "failed";

const ROOM_KIND_LABELS: Readonly<Record<PavraFamilyRoomKind, string | Msg>> = {
  "direct-pavra": msg({ context: "private 1:1 chat with Pavra assistant" })`Pavra`,
  dm: msg({ context: "1:1 direct message between two people" })`Direct message`,
  group: msg({ context: "multi-person family chat room" })`Group`,
  topic: msg({ context: "focused side-topic chat room" })`Topic`,
};

const INVOCATION_STATUS_LABELS: Readonly<Record<PavraFamilyInvocationStatus, string | Msg>> = {
  queued: msg({ context: "family assistant reply queued" })`Waiting for Pavra…`,
  running: msg({ context: "family assistant generating a reply" })`Pavra is replying…`,
  completed: msg({ context: "family assistant reply finished" })`Replied`,
  failed: msg({ context: "family assistant reply failed" })`Pavra could not reply`,
};

const CONNECTION_STATUS_LABELS: Readonly<Record<PavraFamilyChatConnectionStatus, string | Msg>> = {
  connecting: msg({ context: "family chat connection state" })`Connecting…`,
  connected: msg({ context: "family chat connection state" })`Connected`,
  reconnecting: msg({ context: "family chat connection state" })`Reconnecting…`,
  offline: msg({ context: "family chat connection state" })`Offline`,
  unsupported: msg("Update coordinator for family chat."),
  revoked: msg("Access was revoked. Request a new invitation to join again."),
};

const OUTBOX_STATUS_LABELS: Readonly<Record<PavraFamilyOutboxStatus, string | Msg>> = {
  queued: msg("Waiting for connection…"),
  sending: msg({ context: "chat message send status" })`Sending…`,
  retrying: msg({ context: "chat message send status" })`Retrying…`,
  failed: msg({ context: "chat message send status" })`Could not send`,
};

const ERROR_MESSAGES: Readonly<Record<PavraFamilyErrorCode, string | Msg>> = {
  invalid: msg("This family chat request is not valid."),
  expired: msg("This session or confirmation has expired. Try again."),
  revoked: msg("Access was revoked. Request a new invitation to join again."),
  used: msg("This request has already been processed."),
  conflict: msg("This message or room changed elsewhere. Refresh and try again."),
  denied: msg("You do not have permission for this family chat action."),
  limit: msg("A message, room, or rate limit was reached. Wait a moment and try again."),
  invalidCode: msg("That confirmation code did not match."),
  unavailable: msg("Family chat is temporarily unavailable. Check your connection and try again."),
};

export function pavraFamilyChatRoomKindLabel(
  kind: PavraFamilyRoomKind,
  resolve: M = mSource,
): string {
  return resolve(ROOM_KIND_LABELS[kind]);
}

function pavraFamilyChatInvocationStatusLabel(
  status: PavraFamilyInvocationStatus,
  resolve: M = mSource,
): string {
  return resolve(INVOCATION_STATUS_LABELS[status]);
}

export function pavraFamilyChatInvocationStatusText(
  invocation: Pick<PavraFamilyInvocation, "status" | "targetKind" | "workerName">,
  resolve: M = mSource,
): string {
  if (invocation.targetKind !== "worker" || !invocation.workerName) {
    return pavraFamilyChatInvocationStatusLabel(invocation.status, resolve);
  }
  const worker = invocation.workerName;
  switch (invocation.status) {
    case "queued":
      return resolve(msg({ context: "named worker reply queued" })`Waiting for ${{ worker }}…`);
    case "running":
      return resolve(
        msg({ context: "named worker generating a reply" })`${{ worker }} is replying…`,
      );
    case "completed":
      return resolve(INVOCATION_STATUS_LABELS.completed);
    case "failed":
      return resolve(msg({ context: "named worker reply failed" })`${{ worker }} could not reply`);
  }
}

export function pavraFamilyChatConnectionLabel(
  status: PavraFamilyChatConnectionStatus,
  resolve: M = mSource,
): string {
  return resolve(CONNECTION_STATUS_LABELS[status]);
}

export function pavraFamilyOutboxStatusLabel(
  status: PavraFamilyOutboxStatus,
  resolve: M = mSource,
): string {
  return resolve(OUTBOX_STATUS_LABELS[status]);
}

export function pavraFamilyChatErrorMessage(
  code: PavraFamilyErrorCode,
  resolve: M = mSource,
): string {
  return resolve(ERROR_MESSAGES[code]);
}

export function pavraFamilyAllowMemberMentionsConfirm(
  workerName: string,
  resolve: M = mSource,
): { readonly title: string; readonly description: string; readonly confirmLabel: string } {
  return {
    title: resolve(msg`Allow members to mention @${{ worker: workerName }}?`),
    description: resolve(
      msg(
        "Family members in this room will be able to direct a tool-capable worker on the worker's machine. Even though it only receives messages sent after joining this room, it keeps its own prior thread history and context. Approvals stay on the worker's machine for the owner.",
      ),
    ),
    confirmLabel: resolve(msg("Allow members to @")),
  };
}

export function pavraFamilyChatCopy(resolve: M = mSource) {
  return {
    chatsTab: resolve(msg({ context: "bottom navigation tab for family chats" })`Chats`),
    tasksTab: resolve(msg({ context: "bottom navigation tab for family tasks" })`Tasks`),
    meTab: resolve(msg({ context: "bottom navigation tab for member profile and devices" })`Me`),
    familyChats: resolve(msg("Family chats")),
    askPavra: resolve(msg("Ask Pavra")),
    ownerBadge: resolve(msg({ context: "badge identifying the family host owner" })`Owner`),
    workerBadge: resolve(
      msg({ context: "badge identifying an attached named child worker" })`Worker`,
    ),
    namedWorkers: resolve(msg("Named workers")),
    addWorker: resolve(
      msg({ context: "verb, attaches a named worker to a chat room" })`Add worker`,
    ),
    removeWorker: resolve(
      msg({ context: "verb, removes a named worker from a chat room" })`Remove`,
    ),
    allowMemberMentions: resolve(msg("Allow members to @")),
    ownerOnlyTrigger: resolve(msg("Owner only")),
    membersCanMention: resolve(msg("Members can @")),
    noAttachableWorkers: resolve(
      msg(
        "No named workers available yet. Ask your personal assistant to dispatch a named worker first.",
      ),
    ),
    noRoomWorkers: resolve(msg("No named workers in this room yet.")),
    roomWorkersHint: resolve(
      msg(
        "Workers receive only messages sent after joining this room while keeping their own thread context and workspace tools. Approvals stay on the worker's machine for the owner.",
      ),
    ),
    ownerCollabGroupHint: resolve(
      msg("Leave family members unselected to create a private room for you and named workers."),
    ),
    sentReceipt: resolve(msg({ context: "message delivery receipt" })`Sent`),
    readReceipt: resolve(msg({ context: "message read receipt" })`Read`),
    newMessages: resolve(msg("New messages")),
    mentioning: resolve(msg("Mentioning")),
    retry: resolve(msg({ context: "verb, retries sending a failed message" })`Retry`),
    deleteDraft: resolve(msg("Delete draft")),
    readOnlyDm: resolve(msg("This member is no longer in the family. History is read-only.")),
    allowPavraInGroup: resolve(msg("Allow Pavra to reply in this group")),
    allowPavraInGroupHint: resolve(
      msg(
        "Members can explicitly mention Pavra here. Replies use only messages and shared excerpts from this room.",
      ),
    ),
    shareSideChatNotice: resolve(
      msg(
        "Creates a clean family topic with only the selected excerpts and files. Private chat history, assistant memory, working directories, and machine permissions are never shared.",
      ),
    ),
    tasksComingSoon: resolve(
      msg(
        "Tasks requested through Pavra or authorized machine supervisors will track progress and approvals here.",
      ),
    ),
  };
}
