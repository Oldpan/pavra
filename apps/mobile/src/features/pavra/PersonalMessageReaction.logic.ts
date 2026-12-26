import { PavraReaction } from "@t3tools/contracts/pavraWorkspace";

export const PERSONAL_MESSAGE_REACTIONS = PavraReaction.literals;

export const PERSONAL_REACTION_BUTTON_SIZE = 42;
export const PERSONAL_REACTION_TRAY_PADDING_X = 8;
export const PERSONAL_REACTION_TRAY_PADDING_Y = 5;
export const PERSONAL_REACTION_TRAY_GAP = 2;
export const PERSONAL_REACTION_TRAY_WIDTH =
  PERSONAL_MESSAGE_REACTIONS.length * PERSONAL_REACTION_BUTTON_SIZE +
  (PERSONAL_MESSAGE_REACTIONS.length - 1) * PERSONAL_REACTION_TRAY_GAP +
  PERSONAL_REACTION_TRAY_PADDING_X * 2;
export const PERSONAL_REACTION_TRAY_HEIGHT =
  PERSONAL_REACTION_BUTTON_SIZE +
  PERSONAL_REACTION_TRAY_PADDING_Y * 2 +
  PERSONAL_REACTION_TRAY_GAP +
  46;

export function nextPersonalReaction(current: string | null, picked: string): string | null {
  return current === picked ? null : picked;
}

export function deriveReactionTrayPlacement(input: {
  readonly anchorX: number;
  readonly anchorY: number;
  readonly anchorWidth: number;
  readonly anchorHeight: number;
  readonly overlayWidth: number;
  readonly overlayHeight: number;
  readonly topInset: number;
  readonly bottomInset: number;
  readonly align: "left" | "right";
  readonly trayWidth?: number;
  readonly trayHeight?: number;
  readonly margin?: number;
  readonly gap?: number;
}): { readonly left: number; readonly top: number } {
  const trayWidth = input.trayWidth ?? PERSONAL_REACTION_TRAY_WIDTH;
  const trayHeight = input.trayHeight ?? PERSONAL_REACTION_TRAY_HEIGHT;
  const margin = input.margin ?? 12;
  const gap = input.gap ?? 8;

  const preferredLeft =
    input.align === "right" ? input.anchorX + input.anchorWidth - trayWidth : input.anchorX;
  const maxLeft = Math.max(margin, input.overlayWidth - trayWidth - margin);
  const left = Math.min(Math.max(margin, preferredLeft), maxLeft);

  const minTop = input.topInset + margin;
  const maxTop = Math.max(minTop, input.overlayHeight - input.bottomInset - trayHeight - margin);
  const aboveTop = input.anchorY - trayHeight - gap;
  const belowTop = input.anchorY + input.anchorHeight + gap;

  const top =
    aboveTop >= minTop ? Math.min(aboveTop, maxTop) : Math.min(Math.max(minTop, belowTop), maxTop);

  return { left, top };
}
