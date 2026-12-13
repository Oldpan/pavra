import { createFileRoute } from "@tanstack/react-router";
import { PersonalAssistantSettings } from "../pavra/PersonalAssistantSettings";

export const Route = createFileRoute("/_chat/settings/assistant")({
  component: PersonalAssistantSettings,
});
