import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

export const ASSISTANT_NAV_PANEL_ID = "pavra-assistant-nav-panel";
export const ASSISTANT_DESKTOP_MEDIA_QUERY = "(min-width: 40rem)";
const ASSISTANT_INLINE_DOCK_MIN_REM = 44;
const ASSISTANT_PAGE_INLINE_DOCK_MIN_REM = 50;

export interface AssistantPanelState {
  readonly spaceId: string | null;
  readonly pageOpen: boolean;
}

interface PendingDesktopPanelHandOff extends AssistantPanelState {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

let pendingHandOff: PendingDesktopPanelHandOff | null = null;

export function peekAssistantPanelHandOff(ref: ScopedThreadRef): AssistantPanelState | null {
  if (
    pendingHandOff === null ||
    pendingHandOff.environmentId !== ref.environmentId ||
    pendingHandOff.threadId !== ref.threadId
  ) {
    return null;
  }
  return {
    spaceId: pendingHandOff.spaceId,
    pageOpen: pendingHandOff.pageOpen,
  };
}

export function setAssistantPanelHandOff(
  ref: ScopedThreadRef,
  state: AssistantPanelState | null,
): void {
  pendingHandOff =
    state === null
      ? null
      : {
          environmentId: ref.environmentId,
          threadId: ref.threadId,
          spaceId: state.spaceId,
          pageOpen: state.pageOpen,
        };
}

export function clearAssistantPanelHandOff(ref?: ScopedThreadRef): void {
  if (pendingHandOff === null) return;
  if (
    ref === undefined ||
    (pendingHandOff.environmentId === ref.environmentId && pendingHandOff.threadId === ref.threadId)
  ) {
    pendingHandOff = null;
  }
}

export function isAssistantBodyWideForInlineDock(
  bodyElement: HTMLElement | null,
  viewingPage: boolean,
): boolean {
  if (!bodyElement) return false;
  const view = bodyElement.ownerDocument.defaultView;
  const rootFontSize = view
    ? Number.parseFloat(view.getComputedStyle(bodyElement.ownerDocument.documentElement).fontSize)
    : 16;
  const remPx = Number.isFinite(rootFontSize) && rootFontSize > 0 ? rootFontSize : 16;
  const thresholdRem = viewingPage
    ? ASSISTANT_PAGE_INLINE_DOCK_MIN_REM
    : ASSISTANT_INLINE_DOCK_MIN_REM;
  return bodyElement.clientWidth >= thresholdRem * remPx;
}
