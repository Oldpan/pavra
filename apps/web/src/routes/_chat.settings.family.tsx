import { createFileRoute } from "@tanstack/react-router";
import { FamilySettingsPage } from "../pavra/FamilySettingsPage";

export const Route = createFileRoute("/_chat/settings/family")({
  component: FamilySettingsPage,
});
