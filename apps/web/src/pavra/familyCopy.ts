import type { PavraFamilyAvatar, PavraFamilyErrorCode } from "@t3tools/contracts/pavraFamily";
import { msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import type { FamilyTextValidationReason } from "./familyLogic";

type PavraFamilyAvatarEmoji = Exclude<PavraFamilyAvatar, null>;

export const FAMILY_AVATAR_LABELS: Readonly<Record<PavraFamilyAvatarEmoji, string>> = {
  "🐱": msg("Cat"),
  "🐶": msg("Dog"),
  "🐼": msg("Panda"),
  "🐻": msg("Bear"),
  "🦊": msg("Fox"),
  "🐰": msg("Rabbit"),
  "🐧": msg("Penguin"),
  "🌻": msg("Sunflower"),
};

export function familyErrorMessage(code: PavraFamilyErrorCode, resolve: MessageResolver): string {
  switch (code) {
    case "invalid":
      return resolve(msg("The request or invitation is not valid for this host."));
    case "expired":
      return resolve(msg("This invitation or confirmation has expired. Ask for a new one."));
    case "revoked":
      return resolve(msg("Access was revoked. Request a new invitation to join again."));
    case "used":
      return resolve(msg("This one-time invitation has already been used."));
    case "conflict":
      return resolve(msg("This device is already linked to another family identity on that host."));
    case "denied":
      return resolve(msg("The host denied this family action."));
    case "limit":
      return resolve(msg("A rate or capacity limit was reached. Wait a moment and try again."));
    case "invalidCode":
      return resolve(msg("That 8-digit confirmation code did not match. Check it and try again."));
    case "unavailable":
      return resolve(msg("Could not reach the family host. Check your connection and try again."));
  }
}

export function familyNameValidationMessage(
  reason: FamilyTextValidationReason,
  resolve: MessageResolver,
): string {
  switch (reason) {
    case "empty":
      return resolve(msg("Enter a nickname."));
    case "tooLong":
      return resolve(msg("Keep the nickname within 40 characters."));
    case "invalidChars":
      return resolve(msg("Remove unsupported control or hidden formatting characters."));
  }
}

export function familyDeviceLabelValidationMessage(
  reason: FamilyTextValidationReason,
  resolve: MessageResolver,
): string {
  switch (reason) {
    case "empty":
      return resolve(msg("Enter a device label."));
    case "tooLong":
      return resolve(msg("Keep the device label within 64 characters."));
    case "invalidChars":
      return resolve(msg("Remove unsupported control or hidden formatting characters."));
  }
}

export function familyRoomTitleValidationMessage(
  reason: FamilyTextValidationReason,
  resolve: MessageResolver,
): string {
  switch (reason) {
    case "empty":
      return resolve(msg("Enter a room title."));
    case "tooLong":
      return resolve(msg("Keep the room title within 80 characters."));
    case "invalidChars":
      return resolve(msg("Remove unsupported control or hidden formatting characters."));
  }
}

export function familyMessageValidationMessage(
  reason: FamilyTextValidationReason,
  resolve: MessageResolver,
): string {
  switch (reason) {
    case "empty":
      return resolve(msg("Enter a message."));
    case "tooLong":
      return resolve(msg("Keep messages within 8,000 characters."));
    case "invalidChars":
      return resolve(msg("Remove unsupported control or hidden formatting characters."));
  }
}

export function familyExcerptValidationMessage(
  reason: FamilyTextValidationReason,
  resolve: MessageResolver,
): string {
  switch (reason) {
    case "empty":
      return resolve(msg("Selected excerpts cannot be empty."));
    case "tooLong":
      return resolve(msg("Keep each excerpt within 2,000 characters."));
    case "invalidChars":
      return resolve(msg("Remove unsupported control or hidden formatting characters."));
  }
}
