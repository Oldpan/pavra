import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PavraFamilyRoomId } from "@t3tools/contracts/pavraFamilyChat";
import { createFileRoute } from "@tanstack/react-router";
import * as Schema from "effect/Schema";

import { FamilyOwnerChatsPage } from "../pavra/FamilyOwnerChatsPage";

const isRoomId = Schema.is(PavraFamilyRoomId);
const isEnvironmentId = Schema.is(EnvironmentId);

interface FamilyChatsSearch {
  readonly roomId?: PavraFamilyRoomId | undefined;
  readonly environmentId?: EnvironmentId | undefined;
}

function validateFamilyChatsSearch(search: Record<string, unknown>): FamilyChatsSearch {
  const roomId =
    typeof search.roomId === "string" && isRoomId(search.roomId) ? search.roomId : undefined;
  const environmentId =
    typeof search.environmentId === "string" && isEnvironmentId(search.environmentId)
      ? search.environmentId
      : undefined;
  return {
    ...(roomId !== undefined ? { roomId } : {}),
    ...(environmentId !== undefined ? { environmentId } : {}),
  };
}

function FamilyChatsRouteView() {
  const search = Route.useSearch();
  return (
    <FamilyOwnerChatsPage
      initialRoomId={search.roomId ?? null}
      initialEnvironmentId={search.environmentId ?? null}
    />
  );
}

export const Route = createFileRoute("/_chat/family-chats")({
  validateSearch: validateFamilyChatsSearch,
  component: FamilyChatsRouteView,
});
